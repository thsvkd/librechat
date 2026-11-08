import jwt from 'jsonwebtoken';
import type { KeyObject } from 'node:crypto';

/** Far beyond any Access assertion; longer input is refused before it is decoded. */
const MAX_TOKEN_LENGTH = 16 * 1024;

export type AccessJwtFailureCode = 'malformed' | 'algorithm' | 'unknown_key' | 'rejected' | 'email';

export type AccessJwtResult =
  | { ok: true; value: { email: string } }
  | { ok: false; error: { code: AccessJwtFailureCode } };

export interface VerifyAccessJwtOptions {
  /** Exact required `iss`: the team origin, `https://<team>.cloudflareaccess.com`. */
  issuer: string;
  /** The application AUD tag the token's `aud` must contain. */
  audience: string;
  clockToleranceSeconds: number;
  /** The team's RSA key for a `kid`, or null when the key set has no such key. */
  getKey: (kid: string) => Promise<KeyObject | null>;
  now?: () => number;
}

const fail = (code: AccessJwtFailureCode): AccessJwtResult => ({ ok: false, error: { code } });

/**
 * Verifies a Cloudflare Access assertion: RS256 only, signed by the team key its `kid` names,
 * issued by the configured team, for the configured audience, inside its `nbf`..`exp` window,
 * carrying an email. The header is read only to pick the key; nothing in it is trusted until the
 * signature checks out. A key set that cannot be fetched throws, since that is an outage rather
 * than a bad token.
 */
export async function verifyAccessJwt(
  token: string,
  { issuer, audience, clockToleranceSeconds, getKey, now = Date.now }: VerifyAccessJwtOptions,
): Promise<AccessJwtResult> {
  if (token.length > MAX_TOKEN_LENGTH) {
    return fail('malformed');
  }
  const decoded = jwt.decode(token, { complete: true });
  if (decoded == null || typeof decoded.payload !== 'object') {
    return fail('malformed');
  }
  if (decoded.header.alg !== 'RS256') {
    return fail('algorithm');
  }
  const { kid } = decoded.header;
  if (typeof kid !== 'string' || kid.length === 0) {
    return fail('unknown_key');
  }
  const key = await getKey(kid);
  if (!key) {
    return fail('unknown_key');
  }

  let payload: string | jwt.JwtPayload;
  try {
    payload = jwt.verify(token, key, {
      algorithms: ['RS256'],
      issuer,
      audience,
      clockTolerance: clockToleranceSeconds,
      clockTimestamp: Math.floor(now() / 1000),
    });
  } catch {
    return fail('rejected');
  }
  /** jsonwebtoken accepts a token without `exp`; an Access assertion always carries one. */
  if (typeof payload !== 'object' || typeof payload.exp !== 'number') {
    return fail('rejected');
  }
  const email = (payload as { email?: unknown }).email;
  /** Printable ASCII only: lowercasing non-ASCII can fold a lookalike (the Kelvin sign in
   *  `admKin@`) onto another account's address, and Access never pads or encodes an email. */
  if (typeof email !== 'string' || !/^[\x21-\x7e]+$/.test(email)) {
    return fail('email');
  }
  return { ok: true, value: { email } };
}
