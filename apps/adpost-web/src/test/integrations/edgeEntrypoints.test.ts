// @vitest-environment node
/** The real Edge Function handlers with a stubbed Deno runtime: who gets in, and what comes back. */
const state = vi.hoisted(() => ({ env: {} as Record<string, string>, userId: null as string | null, rpc: [] as string[] }));
vi.mock('../../../../../supabase/functions/_shared/edge.ts', () => {
    const admin = { rpc: async (fn: string) => { state.rpc.push(fn); return { data: [], error: null }; } };
    return {
        env: (n: string) => state.env[n], cors: () => ({}),
        json: (_r: Request, status: number, body: unknown) => new Response(JSON.stringify(body), { status }),
        serviceClient: () => admin, resolveDns: async () => [],
        clientsFor: async () => ({ userId: state.userId, admin, user: { rpc: async () => ({ data: { can_view: false, can_sync: false, can_manage: false }, error: null }) } }),
    };
});
type Handler = (r: Request) => Promise<Response>;
const handlers: Record<string, Handler> = {};
const SECRET = 's'.repeat(40);
const post = (fn: string, body: unknown = {}, headers: Record<string, string> = {}) => handlers[fn]!(new Request('https://x.test/', { method: 'POST', body: JSON.stringify(body), headers }));

beforeAll(async () => {
    let current = '';
    vi.stubGlobal('Deno', { serve: (h: Handler) => { handlers[current] = h; } });
    current = 'scheduler';
    await import('../../../../../supabase/functions/integration-scheduler/index.ts');
    current = 'google';
    await import('../../../../../supabase/functions/integration-google/index.ts');
    current = 'sync';
    await import('../../../../../supabase/functions/integration-sync/index.ts');
});
beforeEach(() => {
    state.userId = null;
    state.rpc = [];
    state.env = { GOOGLE_OAUTH_CLIENT_ID: 'cid', GOOGLE_OAUTH_CLIENT_SECRET: 'server-secret', GOOGLE_OAUTH_REDIRECT_URI: 'http://127.0.0.1:5173/oauth/google/callback', INTEGRATION_ENCRYPTION_KEY: btoa('k'.repeat(32)), INTEGRATION_SCHEDULER_SECRET: SECRET };
});

describe('integration-scheduler', () => {
    it('runs only with the exact secret', async () => {
        for (const headers of [{}, { 'x-scheduler-secret': '' }, { 'x-scheduler-secret': SECRET.slice(1) }, { authorization: `Bearer ${SECRET}` }] as Array<Record<string, string>>) expect((await post('scheduler', {}, headers)).status).toBe(401);
        expect(state.rpc).toEqual([]);
        const ok = await post('scheduler', {}, { 'x-scheduler-secret': SECRET });
        expect([ok.status, await ok.json()]).toEqual([200, { succeeded: 0, failed: 0 }]);
        expect(state.rpc).toEqual(['claim_due_google_syncs']);
    });

    it('stays closed when no secret, or a short one, is configured', async () => {
        for (const s of ['', 'short']) {
            state.env.INTEGRATION_SCHEDULER_SECRET = s;
            expect((await post('scheduler', {}, { 'x-scheduler-secret': s })).status).toBe(503);
        }
    });
});

describe.each(['google', 'sync'])('integration-%s', (fn) => {
    const body = { action: fn === 'google' ? 'start' : 'disconnect', websiteId: '11111111-1111-4111-8111-111111111111', provider: 'google_analytics' };
    it('needs a signed-in user, and reveals nothing about a website the user cannot see', async () => {
        expect((await post(fn, body)).status).toBe(401);
        state.userId = 'u1';
        const r = await post(fn, body);
        const text = await r.text();
        expect([r.status, text]).toEqual([404, expect.stringContaining('Website not found')]);
        expect(text).not.toMatch(/server-secret/);
    });
});
