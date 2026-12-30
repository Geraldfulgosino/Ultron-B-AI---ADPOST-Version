/**
 * Google integrations for a website: OAuth start/callback, property selection and syncs.
 * Builds on sync.ts (same permission, run and status rules). Read-only Google scopes.
 *
 * Connection states: not_connected → pending_authorization (OAuth started) → pending_authorization
 * (authorized, property not chosen) → connected (property verified with a real API request).
 */
import { sanitize } from '../ai/errors.ts';
import { assertRedirectUri, buildAuthorizationUrl, createOAuthRequest, DEFAULT_RETRY, exchangeAuthorizationCode, refreshAccessToken, reliableFetch, revokeGoogleToken, resolveDateRange, sha256Hex, todayIn, validateOAuthCallback, type DatePreset, type DateRange, type GoogleOAuthConfig, type GoogleProvider, type RetryPolicy, type StoredOAuthState } from './google.ts';
import { GA4_DIMENSIONS, listGa4Properties, runGa4PeriodTotals, runGa4Report, verifyGa4Property, type Ga4PeriodTotals, type Ga4Row } from './ga4.ts';
import { findOpportunities, GSC_DIMENSIONS, listGscSites, propertyCoversWebsite, querySearchAnalytics, verifyGscProperty, type GscRow } from './gsc.ts';
import type { CrawlFinding } from './crawler.ts';
import { disconnectIntegration, type IntegrationRow, type SyncContext, type SyncRepository } from './sync.ts';
import { assertLiveWebsite, IntegrationError, statusForError, type WebsiteRef } from './types.ts';

export interface GoogleSecret { refreshToken: string; scopes: string[]; grantedAt: string }

export interface GoogleRepository extends SyncRepository {
    saveOAuthState(s: StoredOAuthState & { brandId: string; encryptedVerifier: string }): Promise<void>;
    loadOAuthState(stateHash: string): Promise<(StoredOAuthState & { id: string; encryptedVerifier: string }) | null>;
    consumeOAuthState(id: string): Promise<boolean>;
    encrypt(scope: string, value: unknown): Promise<string>;
    decrypt<T>(scope: string, blob: string): Promise<T>;
    upsertGa4Rows(integration: IntegrationRow, website: WebsiteRef, propertyId: string, rows: Ga4Row[], fetchedAt: string): Promise<number>;
    upsertGscRows(integration: IntegrationRow, website: WebsiteRef, siteUrl: string, rows: GscRow[], fetchedAt: string): Promise<number>;
    /** Other integrations (any website, any client) already connected to this Google property. */
    propertyAssignments(provider: GoogleProvider, propertyId: string, exceptIntegrationId: string): Promise<Array<{ websiteId: string; brandId: string }>>;
    integrationConfig(integrationId: string): Promise<{ externalPropertyId: string | null; config: Record<string, unknown>; accountName: string | null; syncIntervalMinutes: number }>;
    upsertGa4PeriodTotals(integration: IntegrationRow, website: WebsiteRef, propertyId: string, range: DateRange, totals: Ga4PeriodTotals, fetchedAt: string): Promise<void>;
    /** The stored short-lived access token, if any (encrypted at rest). */
    readAccessToken(integrationId: string): Promise<{ token: string; expiresAt: string } | null>;
    /** Exclusive right to refresh for some seconds; null while another request holds it. */
    claimRefresh(integrationId: string, seconds: number): Promise<string | null>;
    /** Ends the lease and stores the result. False if the lease was lost (credentials were replaced meanwhile). */
    endRefresh(integrationId: string, leaseId: string, saved: { accessToken: string; expiresAt: string; secret: GoogleSecret | null } | null): Promise<boolean>;
    /** How many other connections use (or may use) the same Google account. */
    otherConnectionsOfAccount(integrationId: string): Promise<number>;
    claimDueGoogleSync(): Promise<{ websiteId: string; provider: GoogleProvider } | null>;
}

export interface GoogleContext extends Omit<SyncContext, 'repo'> {
    repo: GoogleRepository;
    oauth: GoogleOAuthConfig;
    policy?: Partial<RetryPolicy>;
}

/** A sync ends within this time, before the Edge runtime would stop it without a recorded result. */
const SYNC_BUDGET_MS = 120_000;
const FAILURE_RETRY_MS = 60 * 60_000;
/** Longer than a refresh with all its retries can take. */
const LEASE_SECONDS = 45;

const now = (ctx: { now?: () => Date }) => ctx.now?.() ?? new Date();

async function website(ctx: GoogleContext, websiteId: string, need: 'can_manage' | 'can_sync' | 'can_view') {
    const p = await ctx.repo.permissions(websiteId);
    if (!p.can_view) throw new IntegrationError('not_found', 'Website not found.');
    if (!p[need]) throw new IntegrationError('permission_denied', need === 'can_manage' ? 'Only client or agency administrators can connect Google.' : 'You cannot run syncs for this website.');
    const w = await ctx.repo.website(websiteId);
    if (!w) throw new IntegrationError('not_found', 'Website not found.');
    assertLiveWebsite(w);
    return w;
}

/**
 * A valid access token: the stored one, or a new one. Only the lease holder calls Google; other
 * requests wait for its result. `rejected` is a token Google no longer accepts.
 */
async function accessToken(ctx: GoogleContext, integration: IntegrationRow, rejected?: string): Promise<string> {
    const sleep = ctx.policy?.sleep ?? DEFAULT_RETRY.sleep;
    const usable = async () => {
        const stored = await ctx.repo.readAccessToken(integration.id);
        return stored && stored.token !== rejected && Date.parse(stored.expiresAt) > now(ctx).getTime() + 60_000 ? stored.token : null;
    };
    const giveUpAt = Date.now() + (LEASE_SECONDS + 5) * 1000;
    while (Date.now() < giveUpAt) {
        const ready = await usable();
        if (ready) return ready;
        const secret = await ctx.repo.readSecret<GoogleSecret>(integration.id);
        if (!secret?.refreshToken) throw new IntegrationError('credentials_expired', 'Google is not authorized for this website. Connect Google again.');
        const lease = await ctx.repo.claimRefresh(integration.id, LEASE_SECONDS);
        if (!lease) {
            await sleep(500);
            continue;
        }
        // Another request may have finished its refresh between the check above and the claim.
        const fresh = await usable();
        if (fresh) {
            await ctx.repo.endRefresh(integration.id, lease, null);
            return fresh;
        }
        try {
            const t = await refreshAccessToken(ctx.oauth, secret.refreshToken, reliableFetch(ctx.http.fetch, { ...ctx.policy, timeoutMs: 8_000, maxDelayMs: 5_000 }), now(ctx));
            // Google may replace the refresh token; the old one could stop working.
            const rotated = t.refreshToken && t.refreshToken !== secret.refreshToken ? { ...secret, refreshToken: t.refreshToken } : null;
            if (await ctx.repo.endRefresh(integration.id, lease, { accessToken: t.accessToken, expiresAt: t.expiresAt, secret: rotated })) return t.accessToken;
        } catch (e) {
            // A lost lease means someone reconnected meanwhile: use the new credentials instead.
            if (!(await ctx.repo.endRefresh(integration.id, lease, null))) continue;
            if (e instanceof IntegrationError && e.category === 'credentials_expired') {
                await ctx.repo.updateIntegration(integration.id, { status: 'credentials_expired', lastFailureAt: now(ctx).toISOString(), errorCategory: e.category, lastErrorMessage: e.message, nextSyncAt: null });
            }
            throw e;
        }
    }
    throw new IntegrationError('network', 'Google authorization is being refreshed by another request. Try again in a minute.');
}

/** fetch for Google APIs: reliable, and always with a current access token (connectors pass none). */
async function authorizedFetch(ctx: GoogleContext, integration: IntegrationRow): Promise<typeof fetch> {
    const net = reliableFetch(ctx.http.fetch, ctx.policy);
    let token = await accessToken(ctx, integration);
    return (async (url: string, init: RequestInit = {}) => {
        const send = () => {
            const headers = new Headers(init.headers);
            headers.set('authorization', `Bearer ${token}`);
            return net(url, { ...init, headers });
        };
        const res = await send();
        if (res.status !== 401) return res;
        token = await accessToken(ctx, integration, token);
        return send();
    }) as typeof fetch;
}

/** Step 1 (admins): returns the Google consent URL. State and PKCE verifier are stored server-side. */
export async function startGoogleAuthorization(ctx: GoogleContext, websiteId: string, provider: GoogleProvider) {
    assertRedirectUri(ctx.oauth.redirectUri);
    const w = await website(ctx, websiteId, 'can_manage');
    const integration = (await ctx.repo.integration(websiteId, provider)) ?? (await ctx.repo.ensureIntegration(w, provider, 'oauth2', ctx.userId));
    const { accountName } = await ctx.repo.integrationConfig(integration.id);
    const req = await createOAuthRequest();
    await ctx.repo.saveOAuthState({
        stateHash: req.stateHash, provider, userId: ctx.userId, websiteId, brandId: w.brandId, redirectUri: ctx.oauth.redirectUri,
        expiresAt: new Date(now(ctx).getTime() + 10 * 60_000).toISOString(), consumedAt: null, encryptedVerifier: await ctx.repo.encrypt(req.stateHash, req.verifier),
    });
    if (integration.status === 'not_connected') await ctx.repo.updateIntegration(integration.id, { status: 'pending_authorization' });
    return { authorizationUrl: buildAuthorizationUrl(ctx.oauth, provider, req.state, req.challenge, accountName ?? undefined) };
}

/** Step 2 (callback): validates state, exchanges the code server-side, stores the refresh token encrypted. */
export async function completeGoogleAuthorization(ctx: GoogleContext, query: { state?: string | null; code?: string | null; error?: string | null }) {
    const stateHash = query.state && /^[0-9a-f]{64}$/.test(query.state) ? await sha256Hex(query.state) : '';
    const stored = stateHash ? await ctx.repo.loadOAuthState(stateHash) : null;
    const { code } = await validateOAuthCallback(query, stored, ctx.userId, now(ctx));
    if (stored!.redirectUri !== ctx.oauth.redirectUri) throw new IntegrationError('auth_failed', 'The authorization was started with another redirect address. Start the connection again.');
    if (!(await ctx.repo.consumeOAuthState(stored!.id))) throw new IntegrationError('auth_failed', 'This authorization was already used.');
    const w = await website(ctx, stored!.websiteId, 'can_manage');
    const verifier = await ctx.repo.decrypt<string>(stored!.stateHash, stored!.encryptedVerifier);
    const tokens = await exchangeAuthorizationCode(ctx.oauth, stored!.provider, code, verifier, reliableFetch(ctx.http.fetch, { ...ctx.policy, attempts: 1 }), now(ctx)); // a code works only once
    const integration = (await ctx.repo.integration(w.id, stored!.provider)) ?? (await ctx.repo.ensureIntegration(w, stored!.provider, 'oauth2', ctx.userId));
    await ctx.repo.writeSecret(integration.id, w, { refreshToken: tokens.refreshToken, scopes: tokens.scopes, grantedAt: now(ctx).toISOString() } satisfies GoogleSecret);
    // Authorized, but not 'connected' until a property is chosen and verified.
    await ctx.repo.updateIntegration(integration.id, { status: 'pending_authorization', credentialConfigured: true, accountName: tokens.accountEmail, errorCategory: null, lastErrorMessage: null });
    await ctx.repo.audit(w, ctx.userId, 'integration.authorized', { provider: stored!.provider, scopes: tokens.scopes.join(' ') });
    // Reauthorization: keep the property if this Google account can still read it.
    const { externalPropertyId } = await ctx.repo.integrationConfig(integration.id);
    let next: 'connected' | 'select_property' = 'select_property';
    if (externalPropertyId) {
        try {
            await verifyAndConnect(ctx, { ...integration, credentialConfigured: true }, w, stored!.provider, externalPropertyId);
            next = 'connected';
        } catch (e) {
            if (!(e instanceof IntegrationError)) throw e;
            if (e.category === 'permission_denied' || e.category === 'site_mismatch') await ctx.repo.updateIntegration(integration.id, { externalPropertyId: null, propertyName: null });
        }
    }
    return { websiteId: w.id, provider: stored!.provider, next };
}

async function verifyAndConnect(ctx: GoogleContext, integration: IntegrationRow, w: WebsiteRef, provider: GoogleProvider, propertyId: string): Promise<string> {
    const api = await authorizedFetch(ctx, integration);
    const label = (provider === 'google_analytics' ? (await verifyGa4Property(api, '', propertyId)).displayName : (await verifyGscProperty(api, '', propertyId, w.websiteUrl)).siteUrl).slice(0, 120);
    const at = now(ctx).toISOString();
    await ctx.repo.updateIntegration(integration.id, { status: 'connected', verifiedAt: at, externalPropertyId: propertyId, propertyName: label, label, errorCategory: null, lastErrorMessage: null, nextSyncAt: at });
    return label;
}

export async function listGoogleProperties(ctx: GoogleContext, websiteId: string, provider: GoogleProvider) {
    const w = await website(ctx, websiteId, 'can_manage');
    const integration = await ctx.repo.integration(websiteId, provider);
    if (!integration?.credentialConfigured) throw new IntegrationError('credentials_expired', 'Connect Google first.');
    const api = await authorizedFetch(ctx, integration);
    if (provider === 'google_analytics') return { properties: (await listGa4Properties(api, '')).map((p) => ({ id: p.propertyId, name: p.displayName, account: p.accountName, coversWebsite: null })) };
    return { properties: (await listGscSites(api, '')).map((s) => ({ id: s.siteUrl, name: s.siteUrl, account: s.permissionLevel, coversWebsite: propertyCoversWebsite(s.siteUrl, w.websiteUrl) })) };
}

/** The chosen property is verified with a real API request before the connection becomes 'connected'. */
export async function selectGoogleProperty(ctx: GoogleContext, websiteId: string, provider: GoogleProvider, propertyId: string) {
    const w = await website(ctx, websiteId, 'can_manage');
    const integration = await ctx.repo.integration(websiteId, provider);
    if (!integration?.credentialConfigured) throw new IntegrationError('credentials_expired', 'Connect Google first.');
    // One Google property feeds one website: otherwise two clients' dashboards (e.g. ADPOST and
    // POD) would show the same data. Migration 0012 enforces the same rule in the database.
    const taken = await ctx.repo.propertyAssignments(provider, propertyId, integration.id);
    if (taken.length) {
        throw new IntegrationError('permission_denied', taken.some((t) => t.brandId !== w.brandId)
            ? 'This Google property is already connected to another client’s website. One property can belong to one website only.'
            : 'This Google property is already connected to another website of this client. Disconnect it there first.');
    }
    const label = await verifyAndConnect(ctx, integration, w, provider, propertyId);
    await ctx.repo.audit(w, ctx.userId, 'integration.property_selected', { provider, propertyId });
    return { status: 'connected' as const, propertyId, label };
}

async function googleRun<T>(ctx: GoogleContext, integration: IntegrationRow, w: WebsiteRef, propertyId: string, syncIntervalMinutes: number, kind: string, work: (runId: string) => Promise<{ read: number; written: number; truncated: boolean; result: T }>): Promise<T> {
    const runId = await ctx.repo.startRun(integration, w, kind, ctx.userId);
    const inMs = (ms: number) => new Date(now(ctx).getTime() + ms).toISOString();
    const only = { ifPropertyId: propertyId };
    try {
        const r = await work(runId);
        await ctx.repo.finishRun(runId, { status: 'succeeded', recordsRead: r.read, recordsWritten: r.written, truncated: r.truncated });
        await ctx.repo.updateIntegration(integration.id, { status: 'sync_completed', verifiedAt: now(ctx).toISOString(), lastSuccessAt: now(ctx).toISOString(), errorCategory: null, lastErrorMessage: null, nextSyncAt: inMs(syncIntervalMinutes * 60_000) }, only);
        return r.result;
    } catch (e) {
        const err = e instanceof IntegrationError ? e : new IntegrationError('provider_error', 'The sync failed unexpectedly.');
        await ctx.repo.finishRun(runId, { status: 'failed', recordsRead: 0, recordsWritten: 0, truncated: false, errorCategory: err.category, errorMessage: sanitize(err.message, 300) });
        await ctx.repo.updateIntegration(integration.id, {
            status: statusForError(err.category), lastFailureAt: now(ctx).toISOString(), errorCategory: err.category, lastErrorMessage: sanitize(err.message, 300),
            // Only an administrator can fix these; anything else may recover by itself.
            nextSyncAt: err.category === 'credentials_expired' || err.category === 'permission_denied' ? null : inMs(Math.max(FAILURE_RETRY_MS, (err.retryAfterSeconds ?? 0) * 1000)),
        }, only);
        throw err;
    }
}

async function connected(ctx: GoogleContext, websiteId: string, provider: GoogleProvider) {
    const w = await website(ctx, websiteId, 'can_sync');
    const integration = await ctx.repo.integration(websiteId, provider);
    const cfg = integration ? await ctx.repo.integrationConfig(integration.id) : null;
    if (!integration || !integration.credentialConfigured || !cfg?.externalPropertyId) throw new IntegrationError('not_configured', 'Connect Google and choose a property first.');
    if (!integration.enabled) throw new IntegrationError('permission_denied', 'This integration is disabled.');
    const budget: GoogleContext = { ...ctx, policy: { ...ctx.policy, deadlineAt: ctx.policy?.deadlineAt ?? Date.now() + SYNC_BUDGET_MS } };
    return { ctx: budget, w, integration, propertyId: cfg.externalPropertyId, config: cfg.config, interval: cfg.syncIntervalMinutes };
}

export async function syncGoogleAnalytics(caller: GoogleContext, websiteId: string, preset: DatePreset = 'last_28_days', custom?: DateRange) {
    const { ctx, w, integration, propertyId, config, interval } = await connected(caller, websiteId, 'google_analytics');
    return googleRun(ctx, integration, w, propertyId, interval, 'ga4', async () => {
        const api = await authorizedFetch(ctx, integration);
        const tz = typeof config.timeZone === 'string' ? config.timeZone : 'UTC';
        const { current, previous } = resolveDateRange(preset, todayIn(tz, now(ctx)), custom);
        // Fetch both periods so comparisons never mix in fabricated values.
        const range = { from: previous.from, to: current.to };
        let read = 0, written = 0, truncated = false, timeZone: string | null = null;
        const at = now(ctx).toISOString();
        for (const dim of GA4_DIMENSIONS) {
            const r = await runGa4Report(api, '', propertyId, range, dim);
            timeZone ??= r.timeZone;
            read += r.rows.length;
            written += await ctx.repo.upsertGa4Rows(integration, w, propertyId, r.rows, at);
            truncated ||= r.truncated;
        }
        const totals = await runGa4PeriodTotals(api, '', propertyId, { current, previous });
        if (totals.current) await ctx.repo.upsertGa4PeriodTotals(integration, w, propertyId, current, totals.current, at);
        if (totals.previous) await ctx.repo.upsertGa4PeriodTotals(integration, w, propertyId, previous, totals.previous, at);
        if (timeZone && timeZone !== config.timeZone) await ctx.repo.updateIntegration(integration.id, { config: { ...config, timeZone } });
        return { read, written, truncated, result: { propertyId, current, previous, totals, rows: read, timeZone } };
    });
}

export async function syncSearchConsole(caller: GoogleContext, websiteId: string, preset: DatePreset = 'last_28_days', custom?: DateRange) {
    const { ctx, w, integration, propertyId, interval } = await connected(caller, websiteId, 'google_search_console');
    return googleRun(ctx, integration, w, propertyId, interval, 'gsc', async (runId) => {
        const api = await authorizedFetch(ctx, integration);
        const ranges = resolveDateRange(preset, todayIn('America/Los_Angeles', now(ctx)), custom); // Search Console reports in Pacific Time
        const at = now(ctx).toISOString();
        let read = 0, written = 0, truncated = false, firstIncomplete: string | null = null;
        const byDim: Record<string, { cur: GscRow[]; prev: GscRow[] }> = {};
        for (const dim of GSC_DIMENSIONS) {
            const r = await querySearchAnalytics(api, '', propertyId, { from: ranges.previous.from, to: ranges.current.to }, dim);
            firstIncomplete ??= r.firstIncompleteDate;
            read += r.rows.length;
            written += await ctx.repo.upsertGscRows(integration, w, propertyId, r.rows, at);
            truncated ||= r.truncated;
            byDim[dim] = { cur: r.rows.filter((x) => x.date >= ranges.current.from), prev: r.rows.filter((x) => x.date <= ranges.previous.to) };
        }
        const findings: CrawlFinding[] = [];
        for (const dim of ['query', 'page', 'device'] as const) {
            for (const o of findOpportunities(dim, byDim[dim]!.cur, byDim[dim]!.prev, ranges)) {
                findings.push({
                    checkId: o.checkId, kind: 'heuristic', severity: o.severity, confidence: o.confidence, title: o.title,
                    subjectUrl: dim === 'page' ? o.subject : null, evidence: { ...o.evidence, dimension: dim, subject: o.subject, property: propertyId, firstIncompleteDate: firstIncomplete },
                    recommendation: o.recommendation, suggestedTask: o.severity === 'high' || o.severity === 'medium' ? { title: `${o.title}: ${o.subject}`.slice(0, 200), team: 'seo', priority: o.severity === 'high' ? 'high' : 'medium' } : null,
                    fingerprint: await sha256Hex(`${o.checkId}|${dim}|${o.subject}|${ranges.current.from}|${ranges.current.to}`).then((h) => h.slice(0, 32)),
                });
            }
        }
        const inserted = await ctx.repo.upsertFindings(w, 'gsc', findings, { syncRunId: runId, observedAt: at });
        return { read, written: written + inserted, truncated, result: { propertyId, ...ranges, rows: read, opportunities: findings.length, firstIncompleteDate: firstIncomplete } };
    });
}

/**
 * Removes the connection and its stored credentials. Google's revocation ends the app's access for
 * the whole Google account, so it is skipped while other websites are connected through that account.
 */
export async function disconnectGoogle(ctx: Omit<GoogleContext, 'oauth'>, websiteId: string, provider: GoogleProvider) {
    let googleAccess: 'revoked' | 'kept_for_other_connections' | 'not_revoked' = 'not_revoked';
    const r = await disconnectIntegration(ctx, websiteId, provider, async (secret) => {
        const integration = await ctx.repo.integration(websiteId, provider);
        if (integration && (await ctx.repo.otherConnectionsOfAccount(integration.id)) > 0) {
            googleAccess = 'kept_for_other_connections';
            return;
        }
        const token = (secret as GoogleSecret).refreshToken;
        if (token && (await revokeGoogleToken(token, reliableFetch(ctx.http.fetch, { ...ctx.policy, attempts: 2, timeoutMs: 8_000 })))) googleAccess = 'revoked';
    });
    return { ...r, googleAccess };
}

/**
 * Scheduler: syncs due connections one after another until none is left or time runs short.
 * A failure is recorded on its own connection and does not stop the others.
 */
export async function runDueGoogleSyncs(ctx: GoogleContext): Promise<{ succeeded: number; failed: number }> {
    const started = Date.now();
    const out = { succeeded: 0, failed: 0 };
    while (Date.now() - started < SYNC_BUDGET_MS / 3) {
        const due = await ctx.repo.claimDueGoogleSync();
        if (!due) break;
        const c: GoogleContext = { ...ctx, policy: { ...ctx.policy, deadlineAt: started + SYNC_BUDGET_MS } };
        try {
            await (due.provider === 'google_analytics' ? syncGoogleAnalytics(c, due.websiteId) : syncSearchConsole(c, due.websiteId));
            out.succeeded++;
        } catch {
            out.failed++; // recorded on the run and the connection
        }
    }
    return out;
}
