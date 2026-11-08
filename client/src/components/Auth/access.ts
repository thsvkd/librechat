import { atom } from 'jotai';

/**
 * Whether this page session is done signing in automatically from the Cloudflare Access
 * assertion: set once an attempt starts and on an explicit logout. The edge keeps attaching a
 * valid assertion after logout, so without this the login page would sign the user straight back
 * in.
 */
export const accessLoginSettledAtom = atom(false);

/** Survives a full page load in this tab (an IdP end-session redirect, a reload) after logout. */
const LOGGED_OUT_KEY = 'accessLoginLoggedOut';

/** Storage can be blocked or throw; the in-memory atom still covers the page session then. */
export function markAccessLoggedOut(): void {
  try {
    sessionStorage.setItem(LOGGED_OUT_KEY, '1');
  } catch {
    return;
  }
}

export function clearAccessLoggedOut(): void {
  try {
    sessionStorage.removeItem(LOGGED_OUT_KEY);
  } catch {
    return;
  }
}

export function wasAccessLoggedOut(): boolean {
  try {
    return sessionStorage.getItem(LOGGED_OUT_KEY) === '1';
  } catch {
    return false;
  }
}
