// @vitest-environment node
/** Production behaviour of the Google transport: timeouts, retries, quotas, error classes, API contract. */
import {
    assertRedirectUri, buildAuthorizationUrl, exchangeAuthorizationCode, googleApi, refreshAccessToken, reliableFetch,
} from '../../../../../supabase/functions/_shared/integrations/google.ts';
import { runGa4PeriodTotals, runGa4Report } from '../../../../../supabase/functions/_shared/integrations/ga4.ts';
import { querySearchAnalytics } from '../../../../../supabase/functions/_shared/integrations/gsc.ts';

const API = 'https://analyticsdata.googleapis.com/v1beta/x';
const CFG = { clientId: 'cid', clientSecret: 'server-only-secret', redirectUri: 'https://app.example.com/oauth/google/callback' };
const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });

/** Answers in order; the last answer repeats. An Error is thrown, as fetch does when the network fails. */
function sequence(...answers: Array<Response | Error>) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const f = (async (url: string, init: RequestInit = {}) => {
        const a = answers[Math.min(calls.length, answers.length - 1)]!;
        calls.push({ url, init });
        if (a instanceof Error) throw a;
        return a.clone();
    }) as unknown as typeof fetch;
    return { f, calls };
}
function policy(over: Record<string, unknown> = {}) {
    const slept: number[] = [];
    return { slept, p: { sleep: async (ms: number) => { slept.push(ms); }, random: () => 0, ...over } };
}

describe('reliableFetch', () => {
    it('recovers from a temporary Google outage with increasing delays', async () => {
        const s = sequence(reply(503, {}), new TypeError('fetch failed'), reply(200, { ok: 1 }));
        const { slept, p } = policy();
        expect(await googleApi(reliableFetch(s.f, p), 't', API)).toEqual({ ok: 1 });
        expect(s.calls).toHaveLength(3);
        expect(slept[1]!).toBeGreaterThan(slept[0]!);
    });

    it('a request that never answers times out as a network error', async () => {
        const hang = ((_u: string, init: RequestInit) => new Promise((_r, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)))) as unknown as typeof fetch;
        await expect(googleApi(reliableFetch(hang, policy({ timeoutMs: 10, attempts: 2 }).p), 't', API)).rejects.toMatchObject({ category: 'network', message: expect.stringMatching(/in time/) });
    });

    it('a response body that stalls also times out', async () => {
        const stall = (async (_u: string, init: RequestInit) => new Response(new ReadableStream({ start(c) { init.signal!.addEventListener('abort', () => c.error(init.signal!.reason)); } }))) as unknown as typeof fetch;
        await expect(googleApi(reliableFetch(stall, policy({ timeoutMs: 10, attempts: 1 }).p), 't', API)).rejects.toMatchObject({ category: 'network' });
    });

    it('waits as long as Retry-After asks, and reports it when the wait is too long', async () => {
        const short = policy();
        const ok = sequence(reply(429, {}, { 'retry-after': '3' }), reply(200, { ok: 1 }));
        await googleApi(reliableFetch(ok.f, short.p), 't', API);
        expect(short.slept).toEqual([3000]);
        const long = sequence(reply(429, {}, { 'retry-after': '600' }));
        await expect(googleApi(reliableFetch(long.f, policy().p), 't', API)).rejects.toMatchObject({ category: 'rate_limited', retryAfterSeconds: 600 });
        expect(long.calls).toHaveLength(1);
    });

    it('does not retry permission errors or an exhausted daily quota', async () => {
        for (const reason of ['forbidden', 'quotaExceeded']) {
            const s = sequence(reply(403, { error: { errors: [{ reason }] } }));
            await googleApi(reliableFetch(s.f, policy().p), 't', API).catch(() => undefined);
            expect(s.calls, reason).toHaveLength(1);
        }
    });

    it('starts no further attempt after the deadline', async () => {
        const s = sequence(reply(503, {}));
        await expect(googleApi(reliableFetch(s.f, policy({ deadlineAt: Date.now() - 1 }).p), 't', API)).rejects.toMatchObject({ category: 'network' });
        expect(s.calls).toHaveLength(0);
    });
});

describe('error classification', () => {
    it.each([
        ['quota as 403', 403, { error: { errors: [{ reason: 'quotaExceeded' }] } }, 'rate_limited'],
        ['rate limit as 403', 403, { error: { errors: [{ reason: 'userRateLimitExceeded' }] } }, 'rate_limited'],
        ['missing GA4/GSC permission', 403, { error: { status: 'PERMISSION_DENIED' } }, 'permission_denied'],
        ['API not enabled', 403, { error: { status: 'PERMISSION_DENIED', details: [{ reason: 'SERVICE_DISABLED' }] } }, 'not_configured'],
        ['API not enabled (legacy)', 403, { error: { errors: [{ reason: 'accessNotConfigured' }] } }, 'not_configured'],
    ])('%s', async (_n, status, body, category) => {
        await expect(googleApi(sequence(reply(status, body)).f, 't', API)).rejects.toMatchObject({ category });
    });

    it('a wrong client secret is a server configuration problem, not a reason to reconnect', async () => {
        await expect(refreshAccessToken(CFG, 'rt', sequence(reply(401, { error: 'invalid_client' })).f)).rejects.toMatchObject({ category: 'not_configured' });
        await expect(refreshAccessToken(CFG, 'rt', sequence(reply(400, { error: 'admin_policy_enforced' })).f)).rejects.toMatchObject({ category: 'permission_denied' });
    });

    it('errors never repeat what Google said about tokens or secrets', async () => {
        const s = sequence(reply(400, { error: 'invalid_grant', error_description: 'Token rt-secret-value revoked' }));
        const e = await refreshAccessToken(CFG, 'rt-secret-value', s.f).catch((x: Error) => x);
        expect(String((e as Error).message)).not.toMatch(/rt-secret-value|server-only-secret/);
    });
});

describe('OAuth request', () => {
    it('adds identity-only scopes to the read-only API scope, and preselects the known account', () => {
        const u = new URL(buildAuthorizationUrl(CFG, 'google_analytics', 's', 'c', 'seo@agency.com'));
        expect(u.searchParams.get('scope')!.split(' ')).toEqual(['https://www.googleapis.com/auth/analytics.readonly', 'openid', 'email']);
        expect(u.searchParams.get('login_hint')).toBe('seo@agency.com');
    });

    it('reads the connected account from the ID token, only when it was issued to this client', async () => {
        const idToken = (aud: string) => `h.${btoa(JSON.stringify({ aud, email: 'seo@agency.com', email_verified: true })).replace(/=+$/, '')}.s`;
        const body = (aud: string) => ({ access_token: 'at', refresh_token: 'rt', scope: 'https://www.googleapis.com/auth/analytics.readonly openid', id_token: idToken(aud) });
        expect((await exchangeAuthorizationCode(CFG, 'google_analytics', 'c', 'v', sequence(reply(200, body('cid'))).f)).accountEmail).toBe('seo@agency.com');
        expect((await exchangeAuthorizationCode(CFG, 'google_analytics', 'c', 'v', sequence(reply(200, body('other'))).f)).accountEmail).toBeNull();
    });

    it('accepts only an https (or local development) callback route as redirect URI', () => {
        for (const ok of ['https://app.example.com/oauth/google/callback', 'http://127.0.0.1:5173/oauth/google/callback', 'http://localhost:5173/oauth/google/callback']) expect(() => assertRedirectUri(ok)).not.toThrow();
        for (const bad of ['http://app.example.com/oauth/google/callback', 'https://app.example.com/', 'https://app.example.com/oauth/google/callback?x=1', 'https://u:p@app.example.com/oauth/google/callback', 'nope']) expect(() => assertRedirectUri(bad), bad).toThrow(/redirect/i);
    });
});

describe('GA4 engagement and period totals', () => {
    const metricHeaders = ['activeUsers', 'totalUsers', 'sessions', 'engagedSessions', 'engagementRate', 'screenPageViews', 'eventCount', 'keyEvents', 'userEngagementDuration'].map((name) => ({ name }));
    const values = (...n: number[]) => n.map((x) => ({ value: String(x) }));

    it('requests engagement time with the daily rows', async () => {
        const s = sequence(reply(200, { metricHeaders, rows: [{ dimensionValues: [{ value: '20261101' }], metricValues: values(4, 5, 6, 3, 0.5, 9, 20, 1, 240) }], rowCount: 1 }));
        const r = await runGa4Report(s.f, 't', 'properties/1', { from: '2026-11-01', to: '2026-11-01' }, 'total');
        expect(r.rows[0]).toMatchObject({ userEngagementSeconds: 240 });
    });

    it('asks Google for unique users per period instead of adding up days', async () => {
        const s = sequence(reply(200, { dimensionHeaders: [{ name: 'dateRange' }], metricHeaders, rows: [{ dimensionValues: [{ value: 'current' }], metricValues: values(50, 60, 80, 40, 0.5, 200, 900, 7, 5000) }] }));
        const r = await runGa4PeriodTotals(s.f, 't', 'properties/1', { current: { from: '2026-11-08', to: '2026-11-14' }, previous: { from: '2026-11-01', to: '2026-11-07' } });
        const body = JSON.parse(String(s.calls[0]!.init.body));
        expect(body.dimensions ?? []).toEqual([]);
        expect(body.dateRanges).toEqual([{ name: 'current', startDate: '2026-11-08', endDate: '2026-11-14' }, { name: 'previous', startDate: '2026-11-01', endDate: '2026-11-07' }]);
        expect(r.current).toMatchObject({ activeUsers: 50, totalUsers: 60, sessions: 80, averageEngagementSeconds: 100 });
        expect(r.previous).toBeNull(); // no data is not zero
    });
});

describe('Search Console search appearance', () => {
    it('never groups searchAppearance with another dimension (Google refuses it): lists types, then filters by each', async () => {
        const bodies: Array<{ dimensions: string[]; dimensionFilterGroups?: unknown }> = [];
        const strict = (async (_u: string, init: RequestInit) => {
            const b = JSON.parse(String(init.body));
            bodies.push(b);
            if (b.dimensions.includes('searchAppearance') && b.dimensions.length > 1) return reply(400, { error: { status: 'INVALID_ARGUMENT' } });
            if (b.dimensions[0] === 'searchAppearance') return reply(200, { rows: [{ keys: ['AMP_BLUE_LINK'], clicks: 3, impressions: 30, ctr: 0.1, position: 4 }] });
            return reply(200, { rows: [{ keys: ['2026-11-01'], clicks: 3, impressions: 30, ctr: 0.1, position: 4 }] });
        }) as unknown as typeof fetch;
        const r = await querySearchAnalytics(strict, 't', 'sc-domain:x.com', { from: '2026-11-01', to: '2026-11-02' }, 'searchAppearance');
        expect(r.rows).toEqual([expect.objectContaining({ date: '2026-11-01', dimension: 'searchAppearance', dimensionValue: 'AMP_BLUE_LINK', clicks: 3 })]);
        expect(bodies[1]).toMatchObject({ dimensions: ['date'], dimensionFilterGroups: [{ filters: [{ dimension: 'searchAppearance', operator: 'equals', expression: 'AMP_BLUE_LINK' }] }] });
    });
});
