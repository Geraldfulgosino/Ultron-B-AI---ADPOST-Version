import { connectionHealth } from './integrationHealth';
import type { LiveConnection } from './types';

const NOW = Date.parse('2026-12-30T12:00:00Z');
const base: LiveConnection = {
    status: 'sync_completed', accountName: 'seo@agency.com', propertyId: 'properties/1', propertyName: 'Site', enabled: true,
    lastSuccessAt: '2026-12-30T06:00:00Z', lastFailureAt: null, lastError: null, errorCategory: null, nextSyncAt: '2026-12-31T06:00:00Z',
};
const h = (over: Partial<LiveConnection> | null) => connectionHealth(over && { ...base, ...over }, NOW);

describe('connectionHealth', () => {
    it('healthy only with a recent successful sync', () => {
        expect(h({})).toMatchObject({ label: 'Healthy', level: 'ok', action: null });
        expect(h({ lastSuccessAt: '2026-12-26T06:00:00Z' })).toMatchObject({ level: 'warning', label: 'Data is out of date' });
        expect(h({ status: 'connected', lastSuccessAt: null })).toMatchObject({ level: 'warning', label: 'Waiting for first sync' });
    });

    it('says what an administrator has to do', () => {
        expect(h(null)).toMatchObject({ level: 'off', action: 'connect' });
        expect(h({ status: 'not_connected' })).toMatchObject({ level: 'off', action: 'connect' });
        expect(h({ status: 'pending_authorization', accountName: null })).toMatchObject({ level: 'warning', action: 'connect' });
        expect(h({ status: 'pending_authorization' })).toMatchObject({ level: 'warning', action: 'choose_property' });
        expect(h({ status: 'credentials_expired' })).toMatchObject({ level: 'error', label: 'Reauthorization needed', action: 'reauthorize' });
        expect(h({ status: 'permission_denied' })).toMatchObject({ level: 'error', label: 'No permission', action: 'reauthorize' });
    });

    it('temporary problems recover by themselves; disabled is not an error', () => {
        expect(h({ status: 'sync_failed' })).toMatchObject({ level: 'error', label: 'Last sync failed', action: null });
        expect(h({ status: 'rate_limited' })).toMatchObject({ level: 'warning', action: null });
        expect(h({ enabled: false })).toMatchObject({ level: 'off', label: 'Disabled', action: null });
    });
});
