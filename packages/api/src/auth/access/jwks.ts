import { createPublicKey } from 'node:crypto';
import type { JsonWebKey, KeyObject } from 'node:crypto';

/** Fewest milliseconds between two fetches of one key set, so tokens naming made-up `kid`s
 *  cannot turn every sign-in attempt into a request to the key endpoint. */
export const MIN_REFETCH_INTERVAL_MS: number = 30_000;
/** How long keys past their TTL may still verify tokens while the key endpoint is failing. */
export const MAX_STALE_MS: number = 60 * 60_000;
/** Largest key-set response read; Cloudflare's is a few kilobytes. */
export const MAX_JWKS_BYTES: number = 64 * 1024;

export type AccessKeyFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface AccessKeyLookup {
  certsUrl: string;
  kid: string;
  timeoutMs: number;
  ttlMs: number;
}

/** Thrown when no usable key set exists: the endpoint failed and nothing cached may stand in. */
export class AccessKeysUnavailableError extends Error {
  readonly code: string = 'access_keys_unavailable';
}

interface KeySet {
  keys: Map<string, KeyObject>;
  fetchedAt: number;
}

interface KeySetEntry {
  set?: KeySet;
  lastAttemptAt?: number;
  inflight?: Promise<KeySet>;
}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Access key set is too large');
  }
  const reader = response.body?.getReader();
  if (!reader) {
    return '';
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error('Access key set is too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** RSA signing keys by `kid`; anything else in the set is ignored rather than trusted. */
function parseKeys(body: unknown): Map<string, KeyObject> {
  const list = (body as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(list)) {
    throw new Error('Access key set has no keys');
  }
  const keys = new Map<string, KeyObject>();
  for (const jwk of list as Array<JsonWebKey & { kid?: unknown; use?: unknown }>) {
    if (
      typeof jwk?.kid !== 'string' ||
      jwk.kty !== 'RSA' ||
      (jwk.use != null && jwk.use !== 'sig')
    ) {
      continue;
    }
    try {
      keys.set(jwk.kid, createPublicKey({ key: jwk, format: 'jwk' }));
    } catch {
      continue;
    }
  }
  return keys;
}

/**
 * A cache of the Access team's signing keys. A known `kid` is answered from the cache until its
 * TTL; an unknown one triggers at most one fetch per {@link MIN_REFETCH_INTERVAL_MS}, which picks
 * up rotated keys without letting forged `kid`s hammer the endpoint. A failed fetch is never
 * cached: keys already held keep verifying for {@link MAX_STALE_MS} past their TTL, and the next
 * fetch is tried once the interval passes.
 */
export function createAccessKeyStore({
  fetch,
  now = Date.now,
}: {
  fetch: AccessKeyFetch;
  now?: () => number;
}): (lookup: AccessKeyLookup) => Promise<KeyObject | null> {
  const entries = new Map<string, KeySetEntry>();

  const load = async (certsUrl: string, timeoutMs: number): Promise<KeySet> => {
    const response = await fetch(certsUrl, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: 'application/json' },
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Access key fetch failed with status ${response.status}`);
    }
    const keys = parseKeys(JSON.parse(await readCapped(response, MAX_JWKS_BYTES)));
    /** A set with no usable key is a failed refresh: it must not drop the keys already held. */
    if (keys.size === 0) {
      throw new Error('Access key set has no usable keys');
    }
    return { keys, fetchedAt: now() };
  };

  const refresh = (certsUrl: string, entry: KeySetEntry, timeoutMs: number): Promise<KeySet> => {
    if (!entry.inflight) {
      entry.lastAttemptAt = now();
      entry.inflight = load(certsUrl, timeoutMs)
        .then((set) => {
          entry.set = set;
          return set;
        })
        .finally(() => {
          entry.inflight = undefined;
        });
    }
    return entry.inflight;
  };

  return async ({ certsUrl, kid, timeoutMs, ttlMs }) => {
    let entry = entries.get(certsUrl);
    if (!entry) {
      entry = {};
      entries.set(certsUrl, entry);
    }
    const time = now();
    const cached = entry.set;
    const known = cached?.keys.get(kid) ?? null;
    if (known && cached && time - cached.fetchedAt < ttlMs) {
      return known;
    }
    const usableStale = cached != null && time - cached.fetchedAt < ttlMs + MAX_STALE_MS;
    const mayFetch =
      entry.inflight != null ||
      entry.lastAttemptAt == null ||
      time - entry.lastAttemptAt >= MIN_REFETCH_INTERVAL_MS;
    if (!mayFetch) {
      if (usableStale) {
        return known;
      }
      throw new AccessKeysUnavailableError('Access signing keys are unavailable');
    }
    try {
      return (await refresh(certsUrl, entry, timeoutMs)).keys.get(kid) ?? null;
    } catch (error) {
      if (usableStale) {
        return known;
      }
      throw new AccessKeysUnavailableError('Access signing keys are unavailable', { cause: error });
    }
  };
}
