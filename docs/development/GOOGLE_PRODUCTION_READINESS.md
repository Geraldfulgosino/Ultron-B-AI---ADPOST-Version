# Google GA4 and Search Console: Production Readiness

**Written:** 2026-12-30 (production readiness of the Google integrations; the Netlify "Phase 18" in PHASE_CHECKLIST.md is a different item and stays unauthorized).
**Status:** implemented and tested locally with a fake Google. **No Google request was made, nothing was deployed, no migration was applied.**

Builds on GOOGLE_ANALYTICS_CONNECTOR.md, SEARCH_CONSOLE_CONNECTOR.md, INTEGRATION_SECURITY.md and STAGING_RELEASE_CHECKLIST.md.

## 1. What the audit found
| Finding | Consequence with the real Google | Now |
|---|---|---|
| Search Console was asked for `date` + `searchAppearance` in one request | Google does not allow it, so every Search Console sync would have failed | Types are listed first, then queried one by one |
| Quota errors arrive as HTTP 403 and were read as "permission denied"; a wrong client secret was read as "reconnect" | Administrators sent to fix the wrong thing | Classified by Google's reason |
| No timeout or retry | One short outage failed a sync; a hung request blocked it | Timeouts, up to 3 attempts, `Retry-After`, a 120 s budget per sync |
| A new access token for every request, no coordination | Needless refreshes; parallel refreshes | Encrypted token cache and a refresh lease in the database |
| A sync stopped mid-run stayed "running" | That website could never sync again | Runs older than 15 minutes are closed as interrupted |
| Disconnect always revoked the Google grant | Google's revocation covers the app's whole access for that account, so other websites could lose theirs | Revoked only if no other connection uses the account |
| A sync that ended after a disconnect marked the connection as completed again | Wrong status | Result is written only if the property is unchanged |
| Google account, property name and last sync were never stored; the app had no live Connect or property screen; nothing ran syncs | Not usable from the app | Stored; Integrations page; `integration-scheduler` |
| Unique users were only available per day | Adding days up overstates users against the Google interface | Period totals are requested from Google |

## 2. How it works now
- **OAuth:** authorization code with PKCE, offline access, read-only API scopes plus `openid email` (only to show which account is connected). The redirect URI must be the app's `/oauth/google/callback` (https, or http on localhost) and must be the same at start and callback.
- **Tokens:** refresh and access tokens are AES-256-GCM ciphertext in `integration_secrets`, which no app user can read. A refresh token that Google replaces is stored.
- **Reauthorization:** a revoked or expired grant sets `credentials_expired` and stops the schedule. After signing in again, the property is kept if the account can still read it.
- **Schedule:** `next_sync_at` is set when a property is chosen, after a success (daily by default) and after a temporary failure (1 hour, or longer if Google says so). It is empty when an administrator has to act.
- **Migration 0013:** additive (columns, `ga4_period_totals`, two service-role functions).

### Limits to know
- The **dashboard, SEO overview, insights and reports do not read the synced Google data yet** in live mode; they answer "not available". Connections, syncs and stored rows are complete. Connecting those pages is the next development step.
- When a website changes to another property, older rows stay stored under the old `property_id`. Readers must filter by the current property.
- GA4 does not say which website a property belongs to. **Check the property name and ID before choosing it**; one agency Google account usually sees several clients.
- The connected account's email is hidden from Client Users in the app, but the `integrations` row they may read contains it.
- Rotating `INTEGRATION_ENCRYPTION_KEY` requires every website to reconnect.

## 3. Google Cloud checklist (owner)
Use **two Google Cloud projects**, staging and production. Consent screen, publishing status and revocation belong to the project, so staging cannot affect production.

| Item | Staging | Production |
|---|---|---|
| APIs enabled | Google Analytics **Data** API, Google Analytics **Admin** API (lists properties), Google **Search Console** API | same |
| Consent screen: scopes | `analytics.readonly`, `webmasters.readonly`, `openid`, `email` | same |
| Consent screen: audience | External, **Testing**, with the connecting accounts as test users | **In production**, or Internal if all connecting accounts are in your Google Workspace |
| Authorized domains | none needed for localhost | the app's domain, verified in Search Console |
| OAuth client | Web application | Web application (a separate client) |
| Authorized redirect URI | `http://127.0.0.1:5173/oauth/google/callback` | `https://<app domain>/oauth/google/callback` |
| Privacy policy and home page URL | optional | required for verification |

- **In Testing, Google ends refresh tokens after 7 days.** Weekly "Reauthorization needed" is therefore expected on staging and unacceptable in production.
- The Cloud Console shows whether a scope is sensitive. If it is, plan Google's verification before production.
- Google allows 100 live refresh tokens per account and OAuth client; the oldest stops working silently after that. Each connected website and provider uses one.
- The redirect URI must match exactly: scheme, host, port, path, no trailing slash.

## 4. Supabase checklist
Secrets (`supabase secrets set`, typed by the owner; never in chat, Git or `VITE_*`). Use different values per environment.

| Secret | Functions | Notes |
|---|---|---|
| `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `GOOGLE_OAUTH_REDIRECT_URI` | integration-google, integration-scheduler | From that environment's Google Cloud project |
| `INTEGRATION_ENCRYPTION_KEY` | integration-google, integration-sync, integration-scheduler | 32 random bytes, base64. Keep a copy in a password manager |
| `INTEGRATION_SCHEDULER_SECRET` | integration-scheduler | New. At least 32 random characters |
| `ALLOWED_ORIGINS` | all | The app's origin for that environment |

- **Migrations:** 0006–0013 in order. Staging has 0001–0005.
- **Functions:** `integration-google`, `integration-sync`, `user-invite`; then `integration-scheduler` with `--no-verify-jwt` (the secret header is its only entrance; it answers with counts only).
- **Schedule** (after a manual sync has worked). Store the secret in Vault as `integration_scheduler_secret`, enable `pg_cron` and `pg_net`, then:
```sql
select cron.schedule('google-integration-sync', '*/15 * * * *', $$
    select net.http_post(
        url := 'https://<project ref>.supabase.co/functions/v1/integration-scheduler',
        headers := jsonb_build_object('content-type', 'application/json', 'x-scheduler-secret',
            (select decrypted_secret from vault.decrypted_secrets where name = 'integration_scheduler_secret')),
        body := '{}'::jsonb, timeout_milliseconds := 150000);
$$);
```
- **App:** Supabase mode stays behind `SUPABASE_ADAPTER_READY = false` until staging has passed.

## 5. Websites to connect
| Website | Record | Open point |
|---|---|---|
| Lugenix Digital Services | `seeds/pilot/lugenix_pilot.sql` (agency `lugenix`) | Seed not applied |
| GoldStar ATM | Only in the development sample (agency slug `lugenix-digital-services`, demo website) | **No production record exists.** The owner decides the URL and which agency owns it. Nothing was created or changed |
| ADPOST, Promo On Demand | `seeds/pilot/adpost_pod_pilot.sql` | Needs both production URLs at run time |

VCA has no Google property and inherits none: a property is chosen per website, by an administrator of its own agency, and can be used once in the whole database.

## 6. Staging verification with a real Google account
Prerequisite: STAGING_RELEASE_CHECKLIST.md §2–§9 approved and done. Start with **one** website (Lugenix). Record results in TEST_RESULTS.md as staging results.

1. Sign in as an administrator of the website's agency. Integrations → Google Analytics 4 → **Connect**.
2. On Google's screen, check that only read access and your email are requested. Approve.
3. You return to Integrations. **Choose property**, compare the name and ID with Google Analytics, then **Use this property**. The status is "Waiting for first sync".
4. **Sync now.** Expected: "Healthy", with account, property, last and next sync.
5. Compare with Google Analytics for the same 28 complete days: sessions, active users, total users, views, engagement rate, average engagement time, key events. Use `ga4_period_totals`. Small differences come from late data or Google's data thresholds; anything above about 2% needs an explanation.
6. Repeat 1–5 for Search Console: clicks, impressions, CTR, position, top queries, pages, countries, devices. Query rows add up to less than the total, because Google hides rare queries. The last 2–3 days still change.
7. **Isolation:** as the VCA admin, Lugenix is not reachable. Choosing the same property for another website is refused. A Client User sees the status and no actions.
8. **Token refresh:** sync again after more than one hour. It must work without signing in.
9. **Revocation:** remove the app at myaccount.google.com/permissions, wait until the hour is over, then sync. Expected: "Reauthorization needed". **Reauthorize** keeps the property.
10. **Disconnect** one of two connections of the same account. The other must still sync.
11. **Scheduler:** call without the secret (401), then set up the schedule. "Next sync" moves forward after each run.
12. Check the function logs and the browser's network tab: no token, code or secret.
13. Only then connect GoldStar ATM, ADPOST and POD, one at a time.

**Stop** and disconnect if a website shows another website's numbers, a token appears anywhere, or step 7 fails.

## 7. Before production
- [ ] Section 6 passed on staging for at least 8 days, with the schedule running.
- [ ] Live dashboard pages read the synced data.
- [ ] Production Google Cloud project published (and verified if required).
- [ ] Separate production Supabase project, secrets and redirect URI.
- [ ] Alert or daily check for connections that need reauthorization.
- [ ] Owner approval for each step.
