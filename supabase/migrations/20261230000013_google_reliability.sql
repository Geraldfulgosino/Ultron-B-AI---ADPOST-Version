-- Migration 0013: production reliability for the Google integrations (Phase 18).
--
--  * integrations.next_sync_at: when the scheduler may sync next. Null = not scheduled (not
--    connected, needs reauthorization, or no permission).
--  * integration_secrets: a short-lived access token (AES-GCM ciphertext, like the refresh token)
--    and a refresh lease, so concurrent requests share one token refresh.
--  * GA4 engagement time per day, and period totals as Google computes them (unique users of a
--    period cannot be derived by adding up days).
--  * Two service-role functions: claim a refresh lease, claim due syncs.
--
-- Additive only: no existing row, connection, credential or policy is changed.
-- STATUS: local only. Not applied to staging (needs owner approval with 0006–0012).

alter table public.integrations add column next_sync_at timestamptz;
create index integrations_next_sync_idx on public.integrations (next_sync_at) where next_sync_at is not null;

alter table public.integration_secrets
    add column encrypted_access_token text,
    add column access_token_expires_at timestamptz,
    add column refresh_lease_id uuid,
    add column refresh_lease_until timestamptz;

alter table public.ga4_metric_rows add column user_engagement_seconds numeric(16, 2);

create table public.ga4_period_totals (
    id uuid primary key default gen_random_uuid(),
    integration_id uuid not null references public.integrations (id) on delete cascade,
    brand_id uuid not null references public.brands (id) on delete cascade,
    client_id uuid references public.clients (id) on delete cascade,
    website_id uuid not null references public.websites (id) on delete cascade,
    property_id text not null check (property_id ~ '^properties/[0-9]+$'),
    date_from date not null,
    date_to date not null,
    active_users bigint,
    total_users bigint,
    sessions bigint,
    engaged_sessions bigint,
    engagement_rate numeric(7, 6),
    screen_page_views bigint,
    event_count bigint,
    key_events numeric(14, 2),
    user_engagement_seconds numeric(16, 2),
    -- engagement time per active user
    average_engagement_seconds numeric(12, 2),
    fetched_at timestamptz not null default now(),
    check (date_from <= date_to),
    unique (website_id, property_id, date_from, date_to)
);
create trigger ga4_period_totals_scope before insert on public.ga4_period_totals
    for each row execute function app.integration_row_scope();
alter table public.ga4_period_totals enable row level security;
revoke all on public.ga4_period_totals from anon, authenticated;
grant select on public.ga4_period_totals to authenticated;
grant all on public.ga4_period_totals to service_role;
create policy ga4_period_totals_select on public.ga4_period_totals for select to authenticated
    using (app.can_read_client_row(brand_id, client_id));

/** One refresher per integration. Returns the lease id, or null while another lease is valid. */
create function public.claim_integration_refresh(p_integration_id uuid, p_seconds integer) returns uuid
language sql volatile set search_path = '' as $$
    update public.integration_secrets
    set refresh_lease_id = gen_random_uuid(), refresh_lease_until = now() + make_interval(secs => p_seconds)
    where integration_id = p_integration_id and (refresh_lease_until is null or refresh_lease_until < now())
    returning refresh_lease_id;
$$;

/**
 * Due Google syncs of open agencies and live websites. Claiming moves next_sync_at forward, so two
 * scheduler runs never take the same one, and a crashed run is tried again after 30 minutes.
 */
create function public.claim_due_google_syncs(p_limit integer) returns table (website_id uuid, provider text)
language sql volatile set search_path = '' as $$
    update public.integrations i
    set next_sync_at = now() + interval '30 minutes'
    from (
        select d.id
        from public.integrations d
        join public.websites w on w.id = d.website_id and w.status <> 'archived' and not w.is_demo
        join public.brands b on b.id = w.brand_id and b.status <> 'archived'
        join public.agencies a on a.id = b.agency_id and a.status = 'active'
        where d.provider in ('google_analytics', 'google_search_console')
          and d.enabled and d.credential_configured and d.external_property_id is not null
          and d.status in ('connected', 'syncing', 'sync_completed', 'sync_failed', 'rate_limited')
          and d.next_sync_at <= now()
        order by d.next_sync_at
        limit greatest(1, least(p_limit, 20))
        for update of d skip locked
    ) due
    where i.id = due.id
    returning i.website_id, i.provider;
$$;

revoke all on function public.claim_integration_refresh(uuid, integer), public.claim_due_google_syncs(integer) from public, anon, authenticated;
grant execute on function public.claim_integration_refresh(uuid, integer), public.claim_due_google_syncs(integer) to service_role;
