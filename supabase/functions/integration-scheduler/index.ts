/**
 * integration-scheduler: runs the Google syncs that are due. Called by a cron job, not by users.
 * POST with the header `x-scheduler-secret: <INTEGRATION_SCHEDULER_SECRET>`.
 *
 * Deploy with --no-verify-jwt: the caller has no user session, the secret is the only way in.
 * It can only sync connections an administrator already made (systemRepository: no can_manage).
 * It answers with counts only: no website, agency or property names.
 *
 * STATUS: implemented; NOT deployed. Needs migration 0013, the integration-google secrets and
 * INTEGRATION_SCHEDULER_SECRET, a cron job, and owner approval.
 */
// @ts-nocheck: Deno runtime file; type-checked by `supabase functions deploy`.
import { env, json, serviceClient } from '../_shared/edge.ts';
import { importKey } from '../_shared/integrations/secrets.ts';
import { sha256Hex } from '../_shared/integrations/google.ts';
import { runDueGoogleSyncs } from '../_shared/integrations/googleSync.ts';
import { systemRepository } from '../_shared/integrations/supabaseRepo.ts';

Deno.serve(async (req) => {
    if (req.method !== 'POST') return json(req, 405, { error: 'Method not allowed.' });
    const secret = env('INTEGRATION_SCHEDULER_SECRET');
    if (!secret || secret.length < 32) return json(req, 503, { error: 'The scheduler is not configured.' });
    // Comparing hashes keeps the comparison time independent of how much of the secret matches.
    if ((await sha256Hex(req.headers.get('x-scheduler-secret') ?? '')) !== (await sha256Hex(secret))) return json(req, 401, { error: 'Not allowed.' });
    try {
        const oauth = { clientId: env('GOOGLE_OAUTH_CLIENT_ID'), clientSecret: env('GOOGLE_OAUTH_CLIENT_SECRET'), redirectUri: env('GOOGLE_OAUTH_REDIRECT_URI') };
        if (!oauth.clientId || !oauth.clientSecret) return json(req, 503, { error: 'Google integration is not configured on the server.' });
        const key = await importKey(env('INTEGRATION_ENCRYPTION_KEY'));
        return json(req, 200, await runDueGoogleSyncs({ userId: '', http: { fetch, resolve: async () => [] }, repo: systemRepository(serviceClient(), Promise.resolve(key)), oauth }));
    } catch (e) {
        console.error('integration-scheduler failed', e instanceof Error ? e.name : 'unknown');
        return json(req, 500, { error: 'The scheduled sync failed.' });
    }
});
