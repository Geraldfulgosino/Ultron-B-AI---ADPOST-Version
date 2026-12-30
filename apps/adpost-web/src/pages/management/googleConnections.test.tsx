import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { routes } from '@/app/routes';
import { BackendProvider } from '@/app/backend';
import type { Backend, IntegrationsApi } from '@/data/contracts';
import { LocalBackend } from '@/data/local/backend';
import { DEV_PASSWORD } from '@/data/local/fixtures';
import type { Integration, LiveConnection } from '@/domain/types';
import { ThemeProvider } from '@/theme/ThemeProvider';
import { testDb } from '@/test/helpers';
import { openGoogleConsent } from '@/lib/externalNavigation';

vi.mock('@/lib/externalNavigation', () => ({ openGoogleConsent: vi.fn() }));

const connected: LiveConnection = {
    status: 'sync_completed', accountName: 'seo@agency.com', propertyId: 'properties/1', propertyName: 'POD GA4', enabled: true,
    lastSuccessAt: new Date(Date.now() - 3_600_000).toISOString(), lastFailureAt: null, lastError: null, errorCategory: null, nextSyncAt: new Date(Date.now() + 3_600_000).toISOString(),
};

/** The Integrations page in live mode: a local workspace whose integrations API is a recording fake. */
async function live(connection: LiveConnection | null, user = 'priya@pod.example.test', over: Partial<IntegrationsApi> = {}) {
    const local = new LocalBackend(testDb());
    await local.auth.signIn(user, DEV_PASSWORD);
    const brand = (await local.api().workspace.listBrands()).find((b) => b.brand.slug === 'pod')!.brand;
    const site = (await local.api().websites.list(brand.id))[0]!;
    const row: Integration & { websiteName: string } = {
        id: 'int1', brandId: brand.id, clientId: null, websiteId: site.id, provider: 'google_analytics', status: 'connected', externalAccountName: null, externalPropertyName: null,
        lastSyncedAt: null, lastErrorMessage: null, createdAt: '2026-12-01T00:00:00Z', websiteName: site.name, connection: connection ?? undefined,
    };
    const calls: unknown[][] = [];
    const rec = <R,>(name: string, result: R) => async (...a: unknown[]) => { calls.push([name, ...a]); return result; };
    const integrations: IntegrationsApi = {
        ...local.api().integrations, live: true, list: async () => (connection ? [row] : []),
        startGoogle: rec('startGoogle', { authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?x=1' }),
        googleProperties: rec('googleProperties', [{ id: 'properties/1', name: 'POD GA4', account: 'Agency', coversWebsite: null }, { id: 'properties/2', name: 'Other GA4', account: 'Agency', coversWebsite: null }]),
        selectGoogleProperty: rec('selectGoogleProperty', undefined), sync: rec('sync', row), disconnect: rec('disconnect', row), ...over,
    };
    const backend: Backend = { auth: local.auth, subscribe: (l) => local.subscribe(l), api: () => ({ ...local.api(), integrations }) };
    render(<ThemeProvider><BackendProvider backend={backend}><RouterProvider router={createMemoryRouter(routes, { initialEntries: ['/b/pod/integrations'] })} /></BackendProvider></ThemeProvider>);
    const panel = (await screen.findAllByRole('group', { name: 'Google Analytics 4' }))[0]!;
    return { panel, calls, site, brand };
}

describe('Google connections in live mode', () => {
    it('shows account, property, syncs and health, with no simulated wording', async () => {
        const { panel } = await live(connected);
        for (const t of ['seo@agency.com', 'POD GA4', 'Healthy']) expect(within(panel).getByText(t)).toBeInTheDocument();
        for (const t of ['Google account', 'Property', 'Last successful sync', 'Next sync']) expect(within(panel).getByText(t)).toBeInTheDocument();
        expect(document.body).not.toHaveTextContent(/simulated|mock mode/i);
    });

    it('connect opens Google’s consent screen for this website', async () => {
        const { panel, calls, site, brand } = await live(null);
        await userEvent.click(within(panel).getByRole('button', { name: 'Connect' }));
        await waitFor(() => expect(openGoogleConsent).toHaveBeenCalledWith('https://accounts.google.com/o/oauth2/v2/auth?x=1'));
        expect(calls).toEqual([['startGoogle', brand.id, site.id, 'google_analytics']]);
    });

    it('choosing a property is an explicit decision: nothing is preselected', async () => {
        const { panel, calls, site, brand } = await live({ ...connected, status: 'pending_authorization', propertyId: null, propertyName: null, lastSuccessAt: null, nextSyncAt: null });
        await userEvent.click(within(panel).getByRole('button', { name: 'Choose property' }));
        const select = await within(panel).findByRole('combobox', { name: 'Google Analytics 4 property' });
        const save = within(panel).getByRole('button', { name: 'Use this property' });
        expect(save).toBeDisabled();
        await userEvent.selectOptions(select, 'properties/2');
        await userEvent.click(save);
        await waitFor(() => expect(calls.at(-1)).toEqual(['selectGoogleProperty', brand.id, site.id, 'google_analytics', 'properties/2']));
    });

    it('an expired authorization shows the reason and a Reauthorize action', async () => {
        const { panel, calls } = await live({ ...connected, status: 'credentials_expired', lastError: 'Google authorization expired or was revoked.', nextSyncAt: null });
        expect(within(panel).getByText('Reauthorization needed')).toBeInTheDocument();
        expect(within(panel).getByText('Google authorization expired or was revoked.')).toBeInTheDocument();
        expect(within(panel).getByText('Not scheduled')).toBeInTheDocument();
        expect(within(panel).queryByRole('button', { name: 'Sync now' })).toBeNull();
        await userEvent.click(within(panel).getByRole('button', { name: 'Reauthorize' }));
        await waitFor(() => expect(calls[0]![0]).toBe('startGoogle'));
    });

    it('syncs and disconnects on request; a refused action shows its reason', async () => {
        const { panel, calls } = await live(connected, undefined, { sync: async () => { throw new Error('A sync of this kind is already running.'); } });
        await userEvent.click(within(panel).getByRole('button', { name: 'Sync now' }));
        expect(await within(panel).findByRole('alert')).toHaveTextContent('already running');
        vi.spyOn(window, 'confirm').mockReturnValueOnce(true);
        await userEvent.click(within(panel).getByRole('button', { name: 'Disconnect' }));
        await waitFor(() => expect(calls.at(-1)![0]).toBe('disconnect'));
    });

    it('an overdue schedule is reported, not hidden', async () => {
        const { panel } = await live({ ...connected, nextSyncAt: new Date(Date.now() - 3 * 3_600_000).toISOString() });
        expect(within(panel).getByText(/Overdue/)).toBeInTheDocument();
    });

    it('people without write access see the status and no actions', async () => {
        const { panel } = await live(connected, 'vic@pod.example.test');
        expect(within(panel).getByText('Healthy')).toBeInTheDocument();
        expect(within(panel).queryAllByRole('button')).toEqual([]);
    });
});
