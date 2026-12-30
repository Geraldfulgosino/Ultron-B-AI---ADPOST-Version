// @vitest-environment node
/**
 * The Google integration end to end on real Postgres (PGlite) with the real Edge Function
 * repository, encryption, migrations and RLS. Only Google itself is a fake. Synthetic websites.
 */
import type { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    completeGoogleAuthorization, disconnectGoogle, listGoogleProperties, runDueGoogleSyncs, selectGoogleProperty, startGoogleAuthorization, syncGoogleAnalytics, syncSearchConsole, type GoogleContext, type GoogleRepository,
} from '../../../../../supabase/functions/_shared/integrations/googleSync.ts';
import type { GoogleProvider } from '../../../../../supabase/functions/_shared/integrations/google.ts';
import { importKey } from '../../../../../supabase/functions/_shared/integrations/secrets.ts';
import { supabaseRepository, systemRepository } from '../../../../../supabase/functions/_shared/integrations/supabaseRepo.ts';
import { as, attempt, createDb, MIGRATIONS_DIR, type TestUser } from './pg';
import { pgSupabase } from './pgSupabase';
import { id } from './seed';

const KEY = btoa('k'.repeat(32));
const OAUTH = { clientId: 'cid', clientSecret: 'server-secret', redirectUri: 'http://127.0.0.1:5173/oauth/google/callback' };
const user = (n: number, email: string): TestUser => ({ id: id(n), email });
const U = { adpostAdmin: user(6001, 'admin@adpost.example.test'), vcaAdmin: user(6002, 'admin@vca.example.test'), podClient: user(6003, 'client@pod.example.test'), cmsClient: user(6004, 'client@cms.example.test'), superAdmin: user(6005, 'super@platform.example.test') };
const SITES = { pod: id(6100), fmf: id(6101), cms: id(6102) };
const HOST = { [SITES.pod]: 'pod-live-site.com', [SITES.fmf]: 'fmf-live-site.com', [SITES.cms]: 'cms-live-site.com' };
let db: PGlite;
let other: string;

/** A fake Google whose behaviour each test can change. Refuses what the real API refuses. */
function google() {
    const g = {
        refreshes: 0, revoked: [] as string[], apiCalls: 0, refreshToken: 'rt-secret-1', email: 'seo@agency-one.com', refreshDelay: 0,
        properties: ['properties/1', 'properties/2', 'properties/3'],
        refresh: null as null | (() => Response), api: null as null | ((path: string, token: string) => Response | null), beforeReport: null as null | (() => Promise<void>),
    };
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
    const fetch = (async (input: string, init: RequestInit = {}) => {
        const u = new URL(input);
        const form = () => new URLSearchParams(String(init.body));
        if (u.pathname === '/revoke') { g.revoked.push(form().get('token')!); return json({}); }
        if (u.hostname === 'oauth2.googleapis.com') {
            if (form().get('grant_type') === 'authorization_code') {
                return json({ access_token: 'at-code', refresh_token: g.refreshToken, expires_in: 3600, scope: 'https://www.googleapis.com/auth/analytics.readonly https://www.googleapis.com/auth/webmasters.readonly openid', id_token: `h.${btoa(JSON.stringify({ aud: 'cid', email: g.email }))}.s` });
            }
            g.refreshes++;
            const n = g.refreshes;
            if (g.refreshDelay) await new Promise((r) => setTimeout(r, g.refreshDelay));
            return g.refresh?.() ?? json({ access_token: `at-${n}`, expires_in: 3600 });
        }
        g.apiCalls++;
        const token = new Headers(init.headers).get('authorization')!.replace('Bearer ', '');
        const custom = g.api?.(u.pathname, token);
        if (custom) return custom;
        if (u.pathname.endsWith('/accountSummaries')) return json({ accountSummaries: [{ account: 'accounts/1', displayName: 'Agency', propertySummaries: g.properties.map((property) => ({ property, displayName: `GA4 ${property}` })) }] });
        if (u.pathname === '/webmasters/v3/sites') return json({ siteEntry: Object.values(HOST).map((h) => ({ siteUrl: `sc-domain:${h}`, permissionLevel: 'siteOwner' })) });
        const b = JSON.parse(String(init.body));
        if (u.pathname.endsWith(':runReport')) {
            await g.beforeReport?.();
            const metricValues = b.metrics.map(() => ({ value: '3' }));
            if (!b.dimensions) return json({ dimensionHeaders: [{ name: 'dateRange' }], metricHeaders: b.metrics, rows: b.dateRanges.map((r: { name: string }) => ({ dimensionValues: [{ value: r.name }], metricValues })) });
            return json({ metricHeaders: b.metrics, rows: [{ dimensionValues: b.dimensions.map((d: { name: string }) => ({ value: d.name === 'date' ? '20261201' : 'x' })), metricValues }], rowCount: 1, metadata: { timeZone: 'America/New_York' } });
        }
        if (b.dimensions.includes('searchAppearance') && b.dimensions.length > 1) return json({ error: { status: 'INVALID_ARGUMENT' } }, 400);
        return json({ rows: [{ keys: b.dimensions.map((d: string) => (d === 'date' ? '2026-12-01' : 'x')), clicks: 2, impressions: 20, ctr: 0.1, position: 5 }] });
    }) as unknown as typeof globalThis.fetch;
    return Object.assign(g, { fetch });
}
type Fake = ReturnType<typeof google>;

/** A new context per call = a new Edge Function instance: nothing is kept in memory between them. */
const ctx = (u: TestUser, g: Fake): GoogleContext => ({
    userId: u.id, http: { fetch: g.fetch, resolve: async () => ['93.184.215.14'] }, oauth: OAUTH,
    repo: supabaseRepository(pgSupabase(db, u), pgSupabase(db, 'service_role'), importKey(KEY)) as unknown as GoogleRepository, // Deno file, not type-checked here
    policy: { sleep: () => new Promise((r) => setTimeout(r, 5)), random: () => 0 },
});
async function authorize(g: Fake, website: string, provider: GoogleProvider = 'google_analytics', u = U.adpostAdmin) {
    const { authorizationUrl } = await startGoogleAuthorization(ctx(u, g), website, provider);
    return completeGoogleAuthorization(ctx(u, g), { state: new URL(authorizationUrl).searchParams.get('state')!, code: 'auth-code' });
}
async function connect(g: Fake, website: string, property: string, provider: GoogleProvider = 'google_analytics', u = U.adpostAdmin) {
    await authorize(g, website, provider, u);
    return selectGoogleProperty(ctx(u, g), website, provider, property);
}
const row = async (website: string, provider = 'google_analytics') => (await db.query<Record<string, unknown>>('select * from public.integrations where website_id = $1 and provider = $2', [website, provider])).rows[0]!;
const expireToken = () => db.exec(`update public.integration_secrets set access_token_expires_at = now() - interval '1 minute'`);

beforeAll(async () => {
    db = await createDb();
    const seed = readFileSync(join(MIGRATIONS_DIR, '..', 'seeds', 'dev', 'sample_hierarchy.sql'), 'utf8');
    await db.exec(`set app.allow_dev_seed = 'on';\n${seed}\nreset app.allow_dev_seed;`);
    const A = Object.fromEntries((await db.query<{ slug: string; id: string }>('select slug, id from public.agencies')).rows.map((r) => [r.slug, r.id]));
    const brands = (await db.query<{ slug: string; id: string; agency_id: string }>(`select slug, id, agency_id from public.brands where status = 'active'`)).rows;
    const C = Object.fromEntries(brands.map((r) => [r.slug, r.id]));
    other = brands.find((b) => b.agency_id === A.adpost && b.slug !== 'pod')!.id;
    await db.exec(`
        set role supabase_auth_admin;
        insert into auth.users (id, email, email_confirmed_at) values ${Object.values(U).map((u) => `('${u.id}', '${u.email}', now())`).join(', ')};
        reset role;
        insert into public.platform_admins (user_id) values ('${U.superAdmin.id}');
        insert into public.agency_memberships (agency_id, user_id, role) values ('${A.adpost}', '${U.adpostAdmin.id}', 'agency_admin'), ('${A.vca}', '${U.vcaAdmin.id}', 'agency_admin');
        insert into public.brand_memberships (brand_id, user_id, role) values ('${C.pod}', '${U.podClient.id}', 'client'), ('${C.cms}', '${U.cmsClient.id}', 'client');
        insert into public.websites (id, brand_id, name, website_url) values
            ('${SITES.pod}', '${C.pod}', 'POD live', 'https://${HOST[SITES.pod]}'), ('${SITES.fmf}', '${other}', 'Second live', 'https://${HOST[SITES.fmf]}'), ('${SITES.cms}', '${C.cms}', 'CMS live', 'https://${HOST[SITES.cms]}');
    `);
}, 120_000);
afterAll(async () => db?.close());
beforeEach(async () => { await db.exec('delete from public.integrations; delete from public.integration_oauth_states;'); });

describe('connection', () => {
    it('connects, records account, property and schedule, and survives a restart', async () => {
        const g = google();
        await connect(g, SITES.pod, 'properties/1');
        expect(await row(SITES.pod)).toMatchObject({ status: 'connected', external_account_name: 'seo@agency-one.com', external_property_id: 'properties/1', external_property_name: 'GA4 properties/1', credential_configured: true });
        expect((await row(SITES.pod)).next_sync_at).not.toBeNull();
        // ctx() builds a fresh repository each time, so this sync only has what the database kept.
        await syncGoogleAnalytics(ctx(U.adpostAdmin, g), SITES.pod);
        const after = await row(SITES.pod);
        expect(after).toMatchObject({ status: 'sync_completed', error_category: null });
        expect(after.last_synced_at).not.toBeNull();
        expect((after.next_sync_at as Date).getTime()).toBeGreaterThan(Date.now() + 23 * 3_600_000);
    });

    it('stores tokens only as ciphertext', async () => {
        const g = google();
        await connect(g, SITES.pod, 'properties/1');
        const dump = JSON.stringify([(await db.query('select * from public.integration_secrets')).rows, (await db.query('select * from public.integrations')).rows, (await db.query('select * from public.platform_audit_events')).rows]);
        for (const s of ['rt-secret-1', 'at-1', 'at-code', 'auth-code', 'server-secret']) expect(dump).not.toContain(s);
    });

    it('refuses an unknown state, a used state and a redirect URI that changed in between', async () => {
        const g = google();
        await expect(completeGoogleAuthorization(ctx(U.adpostAdmin, g), { state: 'a'.repeat(64), code: 'c' })).rejects.toMatchObject({ category: 'auth_failed' });
        const { authorizationUrl } = await startGoogleAuthorization(ctx(U.adpostAdmin, g), SITES.pod, 'google_analytics');
        const state = new URL(authorizationUrl).searchParams.get('state')!;
        const moved = { ...ctx(U.adpostAdmin, g), oauth: { ...OAUTH, redirectUri: 'https://other.example.com/oauth/google/callback' } };
        await expect(completeGoogleAuthorization(moved, { state, code: 'c' })).rejects.toMatchObject({ category: 'auth_failed' });
        await completeGoogleAuthorization(ctx(U.adpostAdmin, g), { state, code: 'c' });
        await expect(completeGoogleAuthorization(ctx(U.adpostAdmin, g), { state, code: 'c' })).rejects.toThrow(/already used/);
    });
});

describe('tokens', () => {
    it('reuses a valid access token and refreshes an expired one', async () => {
        const g = google();
        await connect(g, SITES.pod, 'properties/1');
        await syncGoogleAnalytics(ctx(U.adpostAdmin, g), SITES.pod);
        const before = g.refreshes;
        await syncGoogleAnalytics(ctx(U.adpostAdmin, g), SITES.pod);
        expect(g.refreshes).toBe(before);
        await expireToken();
        await syncGoogleAnalytics(ctx(U.adpostAdmin, g), SITES.pod);
        expect(g.refreshes).toBe(before + 1);
    });

    it('concurrent requests share one refresh', async () => {
        const g = google();
        await connect(g, SITES.pod, 'properties/1');
        await expireToken();
        g.refreshes = 0;
        g.refreshDelay = 30;
        await Promise.all([1, 2, 3, 4].map(() => listGoogleProperties(ctx(U.adpostAdmin, g), SITES.pod, 'google_analytics')));
        expect(g.refreshes).toBe(1);
    });

    it('a refresh lease left by a crashed instance expires', async () => {
        const g = google();
        await connect(g, SITES.pod, 'properties/1');
        await expireToken();
        await db.exec(`update public.integration_secrets set refresh_lease_id = gen_random_uuid(), refresh_lease_until = now() - interval '1 second'`);
        await expect(syncGoogleAnalytics(ctx(U.adpostAdmin, g), SITES.pod)).resolves.toBeDefined();
    });

    it('an access token Google rejects early is replaced once, without failing the sync', async () => {
        const g = google();
        await connect(g, SITES.pod, 'properties/1');
        const used = `at-${g.refreshes}`;
        g.api = (_p, token) => (token === used ? new Response('{}', { status: 401 }) : null);
        await syncGoogleAnalytics(ctx(U.adpostAdmin, g), SITES.pod);
        expect((await row(SITES.pod)).status).toBe('sync_completed');
    });

    it('a revoked grant asks for reauthorization, stops the schedule, and reconnecting keeps the property', async () => {
        const g = google();
        await connect(g, SITES.pod, 'properties/1');
        await expireToken();
        g.refresh = () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
        await expect(listGoogleProperties(ctx(U.adpostAdmin, g), SITES.pod, 'google_analytics')).rejects.toMatchObject({ category: 'credentials_expired' });
        expect(await row(SITES.pod)).toMatchObject({ status: 'credentials_expired', error_category: 'credentials_expired', next_sync_at: null });
        g.refresh = null;
        g.refreshToken = 'rt-secret-2';
        expect(await authorize(g, SITES.pod)).toMatchObject({ next: 'connected' });
        expect(await row(SITES.pod)).toMatchObject({ status: 'connected', external_property_id: 'properties/1', error_category: null });
    });

    it('reconnecting with an account that cannot see the property asks for a new choice', async () => {
        const g = google();
        await connect(g, SITES.pod, 'properties/1');
        g.properties = ['properties/9'];
        expect(await authorize(g, SITES.pod)).toMatchObject({ next: 'select_property' });
        expect(await row(SITES.pod)).toMatchObject({ status: 'pending_authorization', external_property_id: null });
    });
});

describe('failures and recovery', () => {
    it('an outage is recorded and rescheduled; the next sync recovers', async () => {
        const g = google();
        await connect(g, SITES.pod, 'properties/1');
        g.api = () => new Response('{}', { status: 503 });
        await expect(syncGoogleAnalytics(ctx(U.adpostAdmin, g), SITES.pod)).rejects.toMatchObject({ category: 'provider_error' });
        const failed = await row(SITES.pod);
        expect(failed).toMatchObject({ status: 'sync_failed', error_category: 'provider_error', credential_configured: true });
        expect((failed.next_sync_at as Date).getTime()).toBeGreaterThan(Date.now());
        g.api = null;
        await syncGoogleAnalytics(ctx(U.adpostAdmin, g), SITES.pod);
        expect(await row(SITES.pod)).toMatchObject({ status: 'sync_completed', last_error_message: null });
    });

    it.each(['google_analytics', 'google_search_console'] as const)('missing %s permission is reported and not retried on schedule', async (provider) => {
        const g = google();
        await connect(g, SITES.pod, provider === 'google_analytics' ? 'properties/1' : `sc-domain:${HOST[SITES.pod]}`, provider);
        g.api = () => new Response(JSON.stringify({ error: { status: 'PERMISSION_DENIED' } }), { status: 403 });
        await expect((provider === 'google_analytics' ? syncGoogleAnalytics : syncSearchConsole)(ctx(U.adpostAdmin, g), SITES.pod)).rejects.toMatchObject({ category: 'permission_denied' });
        expect(await row(SITES.pod, provider)).toMatchObject({ status: 'permission_denied', next_sync_at: null });
    });

    it('two syncs at once: one runs, the other is refused', async () => {
        const g = google();
        await connect(g, SITES.pod, 'properties/1');
        const r = await Promise.allSettled([1, 2].map(() => syncGoogleAnalytics(ctx(U.adpostAdmin, g), SITES.pod)));
        expect(r.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
        expect(r.find((x) => x.status === 'rejected')).toMatchObject({ reason: { category: 'limit_exceeded' } });
    });

    it('a run interrupted by a crash does not block later syncs', async () => {
        const g = google();
        await connect(g, SITES.pod, 'properties/1');
        await db.query(`insert into public.integration_sync_runs (integration_id, brand_id, website_id, provider, kind, started_at) select id, brand_id, website_id, provider, 'ga4', now() - interval '20 minutes' from public.integrations`);
        await syncGoogleAnalytics(ctx(U.adpostAdmin, g), SITES.pod);
        const runs = (await db.query<{ status: string }>('select status from public.integration_sync_runs order by started_at')).rows.map((r) => r.status);
        expect(runs).toEqual(['failed', 'succeeded']);
    });

    it('disconnecting during a sync is not undone when the sync ends', async () => {
        const g = google();
        await connect(g, SITES.pod, 'properties/1');
        g.beforeReport = async () => { g.beforeReport = null; await disconnectGoogle(ctx(U.adpostAdmin, g), SITES.pod, 'google_analytics'); };
        await syncGoogleAnalytics(ctx(U.adpostAdmin, g), SITES.pod).catch(() => undefined);
        expect(await row(SITES.pod)).toMatchObject({ status: 'not_connected', external_property_id: null, credential_configured: false, next_sync_at: null });
    });
});

describe('stored data', () => {
    it('keeps period totals and engagement time, and every Search Console dimension', async () => {
        const g = google();
        await connect(g, SITES.pod, 'properties/1');
        await connect(g, SITES.pod, `sc-domain:${HOST[SITES.pod]}`, 'google_search_console');
        await syncGoogleAnalytics(ctx(U.adpostAdmin, g), SITES.pod);
        await syncGoogleAnalytics(ctx(U.adpostAdmin, g), SITES.pod); // again: no duplicates
        await syncSearchConsole(ctx(U.adpostAdmin, g), SITES.pod);
        expect((await db.query('select active_users::int, average_engagement_seconds::float from public.ga4_period_totals')).rows).toEqual([{ active_users: 3, average_engagement_seconds: 1 }, { active_users: 3, average_engagement_seconds: 1 }]);
        expect((await db.query(`select user_engagement_seconds::int as s from public.ga4_metric_rows where dimension = 'total'`)).rows).toEqual([{ s: 3 }]);
        expect((await db.query<{ dimension: string }>('select dimension from public.gsc_metric_rows order by 1')).rows.map((r) => r.dimension)).toEqual(['country', 'device', 'page', 'query', 'searchAppearance', 'total']);
    });
});

describe('disconnect', () => {
    it('revokes at Google only when no other website uses the same Google account', async () => {
        const g = google();
        await connect(g, SITES.pod, 'properties/1');
        await connect(g, SITES.fmf, 'properties/2');
        expect(await disconnectGoogle(ctx(U.adpostAdmin, g), SITES.pod, 'google_analytics')).toEqual({ status: 'not_connected', googleAccess: 'kept_for_other_connections' });
        expect(g.revoked).toEqual([]);
        await expect(syncGoogleAnalytics(ctx(U.adpostAdmin, g), SITES.fmf)).resolves.toBeDefined();
        expect(await disconnectGoogle(ctx(U.adpostAdmin, g), SITES.fmf, 'google_analytics')).toEqual({ status: 'not_connected', googleAccess: 'revoked' });
        expect(g.revoked).toEqual(['rt-secret-1']);
        expect((await db.query('select 1 from public.integration_secrets')).rows).toEqual([]);
    });
});

describe('isolation', () => {
    it('one property feeds one website, across agencies too', async () => {
        const g = google();
        await connect(g, SITES.pod, 'properties/1');
        await expect(connect(g, SITES.fmf, 'properties/1')).rejects.toMatchObject({ category: 'permission_denied' });
        await expect(connect(g, SITES.cms, 'properties/1', 'google_analytics', U.vcaAdmin)).rejects.toMatchObject({ category: 'permission_denied' });
        expect(await row(SITES.cms)).toMatchObject({ external_property_id: null, status: 'pending_authorization' });
    });

    it('another agency’s admin and Client Users cannot connect, list, choose, sync or disconnect', async () => {
        const g = google();
        await connect(g, SITES.pod, 'properties/1');
        const calls = g.apiCalls;
        for (const [u, category] of [[U.vcaAdmin, 'not_found'], [U.cmsClient, 'not_found'], [U.podClient, 'permission_denied']] as const) {
            const c = ctx(u, g);
            for (const action of [
                () => startGoogleAuthorization(c, SITES.pod, 'google_analytics'), () => listGoogleProperties(c, SITES.pod, 'google_analytics'),
                () => selectGoogleProperty(c, SITES.pod, 'google_analytics', 'properties/2'), () => syncGoogleAnalytics(c, SITES.pod), () => disconnectGoogle(c, SITES.pod, 'google_analytics'),
            ]) await expect(action(), u.email).rejects.toMatchObject({ category });
        }
        expect(g.apiCalls).toBe(calls);
    });

    it('RLS: metrics and totals are visible to the client and its agency only, and read-only', async () => {
        const g = google();
        await connect(g, SITES.pod, 'properties/1');
        await syncGoogleAnalytics(ctx(U.adpostAdmin, g), SITES.pod);
        for (const table of ['ga4_metric_rows', 'ga4_period_totals', 'integrations', 'integration_sync_runs']) {
            const n = async (u: TestUser) => (await as<{ n: number }>(db, u, `select count(*)::int as n from public.${table}`))[0]!.n;
            expect(await n(U.podClient), table).toBeGreaterThan(0);
            expect(await n(U.adpostAdmin), table).toBeGreaterThan(0);
            expect(await n(U.vcaAdmin), table).toBe(0);
            expect(await n(U.cmsClient), table).toBe(0);
        }
        expect(await attempt(db, U.adpostAdmin, 'update public.ga4_period_totals set sessions = 1')).toBe('42501');
        expect(await attempt(db, U.adpostAdmin, 'update public.integrations set next_sync_at = now()')).toBe('42501');
    });

    it('app users cannot call the server-only functions', async () => {
        expect(await attempt(db, U.adpostAdmin, `select public.claim_integration_refresh('${id(1)}', 45)`)).toBe('42501');
        expect(await attempt(db, U.adpostAdmin, 'select * from public.claim_due_google_syncs(5)')).toBe('42501');
        expect(await attempt(db, 'anon', 'select * from public.claim_due_google_syncs(5)')).toBe('42501');
    });
});

describe('scheduled syncs', () => {
    const scheduled = (g: Fake) => ({ ...ctx(U.adpostAdmin, g), userId: '', repo: systemRepository(pgSupabase(db, 'service_role'), importKey(KEY)) as unknown as GoogleRepository });
    const due = () => db.exec(`update public.integrations set next_sync_at = now() - interval '1 minute'`);

    it('syncs what is due, once, and continues after a failure', async () => {
        const g = google();
        await connect(g, SITES.pod, 'properties/1');
        await connect(g, SITES.fmf, 'properties/2');
        await due();
        g.api = (path) => (path.includes('properties/1:') ? new Response('{}', { status: 400 }) : null);
        const [a, b] = await Promise.all([runDueGoogleSyncs(scheduled(g)), runDueGoogleSyncs(scheduled(g))]);
        expect({ succeeded: a.succeeded + b.succeeded, failed: a.failed + b.failed }).toEqual({ succeeded: 1, failed: 1 });
        expect((await db.query('select triggered_by from public.integration_sync_runs')).rows).toEqual([{ triggered_by: null }, { triggered_by: null }]);
        expect(await runDueGoogleSyncs(scheduled(g))).toEqual({ succeeded: 0, failed: 0 });
    });

    it('skips suspended agencies, archived websites, disabled and unauthorized connections', async () => {
        const g = google();
        await connect(g, SITES.pod, 'properties/1');
        const none = async (label: string) => { await due(); expect(await runDueGoogleSyncs(scheduled(g)), label).toEqual({ succeeded: 0, failed: 0 }); };
        await as(db, U.superAdmin, `update public.agencies set status = 'suspended' where slug = 'adpost'`);
        await none('suspended agency');
        await as(db, U.superAdmin, `update public.agencies set status = 'active' where slug = 'adpost'`);
        await db.exec(`update public.websites set status = 'archived' where id = '${SITES.pod}'`);
        await none('archived website');
        await db.exec(`update public.websites set status = 'active' where id = '${SITES.pod}'; update public.integrations set enabled = false`);
        await none('disabled');
        await db.exec(`update public.integrations set enabled = true, status = 'credentials_expired'`);
        await none('reauthorization needed');
    });

    it('the scheduler cannot connect or disconnect anything', async () => {
        const g = google();
        await connect(g, SITES.pod, 'properties/1');
        await expect(disconnectGoogle(scheduled(g), SITES.pod, 'google_analytics')).rejects.toMatchObject({ category: 'permission_denied' });
    });
});

describe('migration compatibility', () => {
    it('0013 keeps connections, credentials and metrics that exist before it', async () => {
        const old = await createDb({ only: (f) => f < '20261230000013' });
        const seed = readFileSync(join(MIGRATIONS_DIR, '..', 'seeds', 'pilot', 'lugenix_pilot.sql'), 'utf8');
        await old.exec(`set app.allow_pilot_seed = 'on';\n${seed}`);
        await old.exec(`
            insert into public.integrations (brand_id, website_id, provider, status, verified_at, credential_configured, external_property_id) select brand_id, id, 'google_analytics', 'connected', now(), true, 'properties/7' from public.websites;
            insert into public.integration_secrets (integration_id, brand_id, encrypted_credentials) select id, brand_id, 'v1.a.b' from public.integrations;
            insert into public.ga4_metric_rows (integration_id, brand_id, website_id, property_id, metric_date, dimension, sessions) select id, brand_id, website_id, 'properties/7', '2026-12-01', 'total', 5 from public.integrations;`);
        const snapshot = async () => (await old.query(`select a.name, b.slug, w.website_url, i.status, i.external_property_id, s.encrypted_credentials, g.sessions::int from public.agencies a join public.brands b on b.agency_id = a.id join public.websites w on w.brand_id = b.id join public.integrations i on i.website_id = w.id join public.integration_secrets s on s.integration_id = i.id join public.ga4_metric_rows g on g.integration_id = i.id`)).rows;
        const before = await snapshot();
        expect(before).toHaveLength(1);
        const file = '20261230000013_google_reliability.sql';
        await old.exec(`set role migrator;\n${readFileSync(join(MIGRATIONS_DIR, file), 'utf8')}\nreset role;`);
        expect(await snapshot()).toEqual(before);
        await old.close();
    }, 60_000);
});
