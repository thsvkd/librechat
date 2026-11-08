import jwt from 'jsonwebtoken';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

export const TEAM = 'https://team.cloudflareaccess.com';
export const CERTS_URL = `${TEAM}/cdn-cgi/access/certs`;
export const AUD = 'a'.repeat(64);
export const NOW_MS = Date.UTC(2026, 10, 8, 12, 0, 0);
export const NOW = Math.floor(NOW_MS / 1000);

export interface TestKey {
  kid: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
}

export function makeKey(kid: string): TestKey {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid, privateKey, publicKey };
}

export function jwksOf(...keys: TestKey[]) {
  return {
    keys: keys.map(({ kid, publicKey }) => ({
      ...publicKey.export({ format: 'jwk' }),
      kid,
      alg: 'RS256',
      use: 'sig',
    })),
  };
}

export function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    aud: [AUD],
    iss: TEAM,
    email: 'Owner@Example.com',
    sub: 'access-sub',
    type: 'app',
    iat: NOW - 60,
    nbf: NOW - 60,
    exp: NOW + 3600,
    ...overrides,
  };
}

export function sign(key: TestKey, payload = claims(), kid = key.kid): string {
  return jwt.sign(payload, key.privateKey, { algorithm: 'RS256', keyid: kid });
}

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** A token assembled by hand, for algorithms jsonwebtoken refuses to produce with these keys. */
export function craft(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  signature: (input: string) => string = () => '',
): string {
  const input = `${b64(header)}.${b64(payload)}`;
  return `${input}.${signature(input)}`;
}

export const hmacWith = (secret: string) => (input: string) =>
  createHmac('sha256', secret).update(input).digest('base64url');

export interface KeyServer {
  current: object;
  status: number;
  fetch: jest.Mock<Promise<Response>, [string]>;
}

/** A key endpoint serving whatever `current` holds, counting requests. */
export function keyServer(initial: object): KeyServer {
  const server: KeyServer = {
    current: initial as object,
    status: 200,
    fetch: jest.fn(async (url: string) => {
      if (url !== CERTS_URL) {
        throw new Error(`unexpected fetch to ${url}`);
      }
      return new Response(JSON.stringify(server.current), {
        status: server.status,
        headers: { 'content-type': 'application/json' },
      });
    }),
  };
  return server;
}
