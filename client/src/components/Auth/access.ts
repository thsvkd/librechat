import { atom } from 'jotai';

/**
 * Whether this page session is done signing in automatically from the Cloudflare Access
 * assertion: set once an attempt starts and on an explicit logout. The edge keeps attaching a
 * valid assertion after logout, so without this the login page would sign the user straight back
 * in; a full reload clears it and signs in again from Access.
 */
export const accessLoginSettledAtom = atom(false);
