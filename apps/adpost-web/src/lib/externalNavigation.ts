import { assertGoogleConsentUrl } from '@/data/supabase/integrationsClient';

/** Leaves the app for Google's consent screen. Any other address is refused. */
export function openGoogleConsent(url: string): void {
    window.location.assign(assertGoogleConsentUrl(url));
}
