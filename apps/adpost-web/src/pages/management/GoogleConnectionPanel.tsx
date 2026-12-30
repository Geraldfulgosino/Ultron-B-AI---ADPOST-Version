import { useId, useState } from 'react';
import { Badge, Button, ErrorState, Select, type BadgeVariant } from '@/components/ui';
import { useAction, useBrand } from '@/app/backend';
import type { GooglePropertyOption } from '@/data/contracts';
import { connectionHealth, type ConnectionHealth } from '@/domain/integrationHealth';
import type { Integration, IntegrationProvider, Website } from '@/domain/types';
import { openGoogleConsent } from '@/lib/externalNavigation';
import { formatDateTime } from '@/lib/utils';
import { PROVIDER_LABELS } from '@/pages/seo/labels';

const VARIANT: Record<ConnectionHealth['level'], BadgeVariant> = { ok: 'green', warning: 'yellow', error: 'red', off: 'gray' };
const OVERDUE_MS = 3_600_000;

/** The schedule as stored. A due time long past means that no scheduler picked it up. */
function nextSync(at: string | null): string {
    if (!at) return 'Not scheduled';
    const late = Date.now() - Date.parse(at);
    if (late > OVERDUE_MS) return `Overdue since ${formatDateTime(at)}`;
    return late > 0 ? 'Due now' : formatDateTime(at);
}

/** One website's live connection to GA4 or Search Console: state, history and administrator actions. */
export function GoogleConnectionPanel({ website, provider, integration, onChange }: { website: Website; provider: IntegrationProvider; integration: Integration | undefined; onChange: () => void }) {
    const { brand, can } = useBrand();
    const selectId = useId();
    const [options, setOptions] = useState<GooglePropertyOption[] | null>(null);
    const [choice, setChoice] = useState('');
    const authorize = useAction((api) => api.integrations.startGoogle(brand.id, website.id, provider));
    const load = useAction((api) => api.integrations.googleProperties(brand.id, website.id, provider));
    const select = useAction(async (api, id: string) => { await api.integrations.selectGoogleProperty(brand.id, website.id, provider, id); return true; });
    const sync = useAction((api, id: string) => api.integrations.sync(brand.id, id));
    const disconnect = useAction((api, id: string) => api.integrations.disconnect(brand.id, id));
    const actions = [authorize, load, select, sync, disconnect];
    const error = actions.find((a) => a.error)?.error;
    const busy = actions.some((a) => a.pending);

    const c = integration?.connection;
    const health = connectionHealth(c);
    const label = PROVIDER_LABELS[provider];
    const authorized = !!c && c.status !== 'not_connected' && c.status !== 'credentials_expired' && !(c.status === 'pending_authorization' && !c.accountName);
    const canSync = authorized && !!c.propertyId && c.enabled && c.status !== 'pending_authorization';

    /** Runs one action at a time; a failed action may also have changed the stored status. */
    const act = async (work: () => Promise<unknown>) => {
        actions.forEach((a) => a.clearError());
        await work();
        onChange();
    };
    const signIn = () => act(async () => {
        const r = await authorize.run();
        if (r) openGoogleConsent(r.authorizationUrl);
    });
    const choose = () => act(async () => {
        setChoice('');
        setOptions((await load.run()) ?? null);
    });
    const save = () => act(async () => {
        if (await select.run(choice)) setOptions(null);
    });

    const facts: Array<[string, string]> = c && c.status !== 'not_connected' ? [
        ...(can.write ? [['Google account', c.accountName ?? 'Unknown'] as [string, string]] : []),
        ['Property', c.propertyName ?? c.propertyId ?? 'Not chosen'],
        ['Last successful sync', c.lastSuccessAt ? formatDateTime(c.lastSuccessAt) : 'Never'],
        ['Next sync', nextSync(c.nextSyncAt)],
    ] : [];

    return (
        <div role="group" aria-label={label} className="space-y-3 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-medium text-fg">{label}</p>
                <Badge variant={VARIANT[health.level]}>{health.label}</Badge>
            </div>
            <p className="text-xs text-fg-muted">{health.detail}</p>
            {facts.length > 0 && (
                <dl className="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-2">
                    {facts.map(([k, v]) => (
                        <div key={k} className="min-w-0">
                            <dt className="text-fg-muted">{k}</dt>
                            <dd className="break-words text-fg">{v}</dd>
                        </div>
                    ))}
                </dl>
            )}
            {c?.lastError && (
                <div className="text-xs">
                    <p className="text-fg-muted">Last error{c.lastFailureAt ? ` (${formatDateTime(c.lastFailureAt)})` : ''}</p>
                    <p className="text-danger-strong">{c.lastError}</p>
                </div>
            )}
            {error ? <ErrorState error={error} /> : null}
            {options && (
                <div className="space-y-2">
                    <label htmlFor={selectId} className="block text-xs font-medium text-fg">{label} property</label>
                    {options.length ? (
                        <Select id={selectId} value={choice} onChange={(e) => setChoice(e.target.value)}>
                            <option value="">Choose the property of {website.name}</option>
                            {options.map((o) => (
                                <option key={o.id} value={o.id} disabled={o.coversWebsite === false}>
                                    {o.name} ({o.account}){o.name !== o.id ? ` · ${o.id}` : ''}{o.coversWebsite === false ? ' · other website' : ''}
                                </option>
                            ))}
                        </Select>
                    ) : (
                        <p className="text-xs text-fg-muted">This Google account has no property to choose. Give it access in Google, or reauthorize with another account.</p>
                    )}
                    <div className="flex gap-2">
                        <Button size="sm" disabled={!choice || busy} loading={select.pending} onClick={() => void save()}>Use this property</Button>
                        <Button size="sm" variant="ghost" onClick={() => setOptions(null)}>Cancel</Button>
                    </div>
                </div>
            )}
            {!options && (can.write || can.admin) && (
                <div className="flex flex-wrap gap-2">
                    {can.write && canSync && <Button size="sm" variant="secondary" disabled={busy} loading={sync.pending} onClick={() => void act(() => sync.run(integration!.id))}>Sync now</Button>}
                    {can.admin && health.action === 'connect' && <Button size="sm" disabled={busy} loading={authorize.pending} onClick={() => void signIn()}>Connect</Button>}
                    {can.admin && health.action === 'reauthorize' && <Button size="sm" disabled={busy} loading={authorize.pending} onClick={() => void signIn()}>Reauthorize</Button>}
                    {can.admin && authorized && <Button size="sm" variant={health.action === 'choose_property' ? 'primary' : 'ghost'} disabled={busy} loading={load.pending} onClick={() => void choose()}>{c.propertyId ? 'Change property' : 'Choose property'}</Button>}
                    {can.admin && c && c.status !== 'not_connected' && (
                        <Button size="sm" variant="ghost" disabled={busy} loading={disconnect.pending} onClick={() => confirm(`Disconnect ${label} from ${website.name}? The stored Google authorization is deleted. Data already synced is kept.`) && void act(() => disconnect.run(integration!.id))}>Disconnect</Button>
                    )}
                </div>
            )}
        </div>
    );
}
