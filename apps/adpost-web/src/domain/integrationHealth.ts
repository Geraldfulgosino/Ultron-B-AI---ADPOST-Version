import type { LiveConnection } from './types';

export interface ConnectionHealth {
    level: 'ok' | 'warning' | 'error' | 'off';
    label: string;
    detail: string;
    /** What an administrator has to do; null when nothing is needed or it recovers by itself. */
    action: 'connect' | 'choose_property' | 'reauthorize' | null;
}

const STALE_MS = 48 * 3_600_000;

/** One answer to "is this connection working, and does someone have to act?". */
export function connectionHealth(c: LiveConnection | null | undefined, now = Date.now()): ConnectionHealth {
    if (!c || c.status === 'not_connected') return { level: 'off', label: 'Not connected', detail: 'No Google data is read for this website.', action: 'connect' };
    if (!c.enabled || c.status === 'disabled') return { level: 'off', label: 'Disabled', detail: 'Syncs are switched off for this connection.', action: null };
    switch (c.status) {
        case 'credentials_expired':
            return { level: 'error', label: 'Reauthorization needed', detail: 'Google no longer accepts the stored authorization.', action: 'reauthorize' };
        case 'permission_denied':
            return { level: 'error', label: 'No permission', detail: 'The Google account cannot read this property. Restore its access in Google, or connect another account.', action: 'reauthorize' };
        case 'pending_authorization':
            return c.accountName
                ? { level: 'warning', label: 'Property not chosen', detail: 'Google is authorized. Choose the property of this website.', action: 'choose_property' }
                : { level: 'warning', label: 'Sign-in not finished', detail: 'The Google sign-in was started but not completed.', action: 'connect' };
        case 'sync_failed':
            return { level: 'error', label: 'Last sync failed', detail: 'The next sync tries again.', action: null };
        case 'rate_limited':
            return { level: 'warning', label: 'Google limit reached', detail: 'Google limits the number of requests. The next sync tries again.', action: null };
        default:
            if (!c.lastSuccessAt) return { level: 'warning', label: 'Waiting for first sync', detail: 'The property is verified; no data has been read yet.', action: null };
            if (now - Date.parse(c.lastSuccessAt) > STALE_MS) return { level: 'warning', label: 'Data is out of date', detail: 'The last successful sync is more than two days old.', action: null };
            return { level: 'ok', label: 'Healthy', detail: 'The last sync succeeded.', action: null };
    }
}
