import jwt from 'jsonwebtoken';
import {
  AUD,
  NOW,
  TEAM,
  NOW_MS,
  CERTS_URL,
  sign,
  craft,
  claims,
  jwksOf,
  makeKey,
  hmacWith,
  keyServer,
} from './__fixtures__/keys';
import { AccessKeysUnavailableError, MIN_REFETCH_INTERVAL_MS, createAccessKeyStore } from './jwks';
import { verifyAccessJwt } from './verify';

const TTL_MS = 600_000;
const key1 = makeKey('kid-1');
const key2 = makeKey('kid-2');
const stranger = makeKey('kid-1');

function setup(initial: object = jwksOf(key1)) {
  const server = keyServer(initial);
  const clock = { now: NOW_MS };
  const now = () => clock.now;
  const getKey = createAccessKeyStore({ fetch: server.fetch, now });
  const verify = (token: string) =>
    verifyAccessJwt(token, {
      issuer: TEAM,
      audience: AUD,
      clockToleranceSeconds: 30,
      now,
      getKey: (kid) => getKey({ certsUrl: CERTS_URL, kid, timeoutMs: 5000, ttlMs: TTL_MS }),
    });
  return { server, clock, verify };
}

const failure = (code: string) => ({ ok: false, error: { code } });

describe('verifyAccessJwt', () => {
  it('accepts a token the team key signed for this application and returns its email', async () => {
    const { verify, server } = setup();
    await expect(verify(sign(key1))).resolves.toEqual({
      ok: true,
      value: { email: 'Owner@Example.com' },
    });
    expect(server.fetch).toHaveBeenCalledTimes(1);
  });

  it('refuses alg none without fetching any key', async () => {
    const { verify, server } = setup();
    const token = craft({ alg: 'none', typ: 'JWT', kid: 'kid-1' }, claims());
    await expect(verify(token)).resolves.toEqual(failure('algorithm'));
    expect(server.fetch).not.toHaveBeenCalled();
  });

  it('refuses HS256 signed with the public key (algorithm confusion)', async () => {
    const { verify } = setup();
    const pem = key1.publicKey.export({ format: 'pem', type: 'spki' }).toString();
    const token = craft({ alg: 'HS256', typ: 'JWT', kid: 'kid-1' }, claims(), hmacWith(pem));
    await expect(verify(token)).resolves.toEqual(failure('algorithm'));
  });

  it('refuses another RSA algorithm even when the team key made the signature', async () => {
    const { verify } = setup();
    const token = jwt.sign(claims(), key1.privateKey, { algorithm: 'RS512', keyid: 'kid-1' });
    await expect(verify(token)).resolves.toEqual(failure('algorithm'));
  });

  it('refuses a signature made by a key that only borrows the kid', async () => {
    const { verify } = setup();
    await expect(verify(sign(stranger))).resolves.toEqual(failure('rejected'));
  });

  it('refuses a token whose payload was altered after signing', async () => {
    const { verify } = setup();
    const [header, , signature] = sign(key1).split('.');
    const forged = Buffer.from(JSON.stringify(claims({ email: 'admin@example.com' }))).toString(
      'base64url',
    );
    await expect(verify(`${header}.${forged}.${signature}`)).resolves.toEqual(failure('rejected'));
  });

  it('refuses garbage and oversized input as malformed', async () => {
    const { verify, server } = setup();
    await expect(verify('not-a-jwt')).resolves.toEqual(failure('malformed'));
    await expect(verify(`${sign(key1)}${'a'.repeat(20_000)}`)).resolves.toEqual(
      failure('malformed'),
    );
    expect(server.fetch).not.toHaveBeenCalled();
  });

  it('refetches once for an unknown kid, then refuses it', async () => {
    const { verify, server, clock } = setup();
    await expect(verify(sign(key1))).resolves.toMatchObject({ ok: true });
    server.fetch.mockClear();
    clock.now += MIN_REFETCH_INTERVAL_MS;
    const unknown = makeKey('kid-unknown');

    await expect(verify(sign(unknown))).resolves.toEqual(failure('unknown_key'));
    expect(server.fetch).toHaveBeenCalledTimes(1);
    await expect(verify(sign(unknown))).resolves.toEqual(failure('unknown_key'));
    expect(server.fetch).toHaveBeenCalledTimes(1);
  });

  it('does not refetch for every forged kid in a flood, only once per interval', async () => {
    const { verify, server, clock } = setup();
    const forged = makeKey('forged');
    for (let i = 0; i < 25; i++) {
      await expect(verify(sign(forged, claims(), `forged-${i}`))).resolves.toEqual(
        failure('unknown_key'),
      );
    }
    expect(server.fetch).toHaveBeenCalledTimes(1);

    clock.now += MIN_REFETCH_INTERVAL_MS;
    for (let i = 0; i < 25; i++) {
      await verify(sign(forged, claims({ exp: NOW + 7200 }), `forged-again-${i}`));
    }
    expect(server.fetch).toHaveBeenCalledTimes(2);
  });

  it('picks up a rotated key the next time a token names it', async () => {
    const { verify, server, clock } = setup();
    await expect(verify(sign(key1))).resolves.toMatchObject({ ok: true });

    server.current = jwksOf(key1, key2);
    clock.now += MIN_REFETCH_INTERVAL_MS;
    await expect(verify(sign(key2))).resolves.toMatchObject({ ok: true });
    expect(server.fetch).toHaveBeenCalledTimes(2);
  });

  it('refuses a token from another team', async () => {
    const { verify } = setup();
    const token = sign(key1, claims({ iss: 'https://other.cloudflareaccess.com' }));
    await expect(verify(token)).resolves.toEqual(failure('rejected'));
  });

  it('refuses a token for other applications and accepts one whose aud list includes ours', async () => {
    const { verify } = setup();
    await expect(verify(sign(key1, claims({ aud: ['b'.repeat(64), 'c'] })))).resolves.toEqual(
      failure('rejected'),
    );
    await expect(verify(sign(key1, claims({ aud: ['b'.repeat(64), AUD] })))).resolves.toMatchObject(
      { ok: true },
    );
  });

  it('refuses an expired token beyond the clock tolerance', async () => {
    const { verify } = setup();
    await expect(verify(sign(key1, claims({ exp: NOW - 31 })))).resolves.toEqual(
      failure('rejected'),
    );
    await expect(verify(sign(key1, claims({ exp: NOW - 10 })))).resolves.toMatchObject({
      ok: true,
    });
  });

  it('refuses a token that is not valid yet', async () => {
    const { verify } = setup();
    await expect(verify(sign(key1, claims({ nbf: NOW + 120 })))).resolves.toEqual(
      failure('rejected'),
    );
  });

  it('refuses a token with no expiry', async () => {
    const { verify } = setup();
    const { exp: _exp, ...noExpiry } = claims();
    await expect(verify(sign(key1, noExpiry))).resolves.toEqual(failure('rejected'));
  });

  it.each([
    ['missing', undefined],
    ['empty', '  '],
    ['not a string', ['owner@example.com']],
    ['a Kelvin-sign lookalike that lowercases onto admkin@', 'admKin@example.com'],
    ['padded with whitespace', ' owner@example.com '],
    ['carrying an inner space', 'owner @example.com'],
    ['a fullwidth lookalike', 'ｏwner@example.com'],
  ])('refuses a token whose email is %s', async (_name, email) => {
    const { verify } = setup();
    await expect(verify(sign(key1, claims({ email })))).resolves.toEqual(failure('email'));
  });

  it('passes an upper-case ASCII email through unchanged for the case-insensitive lookup', async () => {
    const { verify } = setup();
    await expect(verify(sign(key1, claims({ email: 'OWNER@EXAMPLE.COM' })))).resolves.toEqual({
      ok: true,
      value: { email: 'OWNER@EXAMPLE.COM' },
    });
  });
});

describe('createAccessKeyStore', () => {
  it('throws, without caching the failure, when the endpoint fails and nothing is cached', async () => {
    const { verify, server, clock } = setup();
    server.status = 500;
    await expect(verify(sign(key1))).rejects.toBeInstanceOf(AccessKeysUnavailableError);
    await expect(verify(sign(key1))).rejects.toBeInstanceOf(AccessKeysUnavailableError);
    expect(server.fetch).toHaveBeenCalledTimes(1);

    server.status = 200;
    clock.now += MIN_REFETCH_INTERVAL_MS;
    await expect(verify(sign(key1))).resolves.toMatchObject({ ok: true });
  });

  it('keeps verifying with expired keys for a limited time while the endpoint fails', async () => {
    const { verify, server, clock } = setup();
    await expect(verify(sign(key1))).resolves.toMatchObject({ ok: true });

    server.status = 503;
    clock.now += TTL_MS + 1;
    const fresh = () => sign(key1, claims({ iat: clock.now / 1000, exp: clock.now / 1000 + 600 }));
    await expect(verify(fresh())).resolves.toMatchObject({ ok: true });
    expect(server.fetch).toHaveBeenCalledTimes(2);

    clock.now += 2 * 60 * 60_000;
    await expect(verify(fresh())).rejects.toBeInstanceOf(AccessKeysUnavailableError);
  });

  it('refuses a key set larger than the cap', async () => {
    const { verify, server } = setup();
    server.current = { ...jwksOf(key1), padding: 'x'.repeat(70 * 1024) };
    await expect(verify(sign(key1))).rejects.toBeInstanceOf(AccessKeysUnavailableError);
  });

  it('ignores keys that are not RSA signing keys', async () => {
    const { verify, server } = setup();
    const [good] = jwksOf(key1).keys;
    const [encryption] = jwksOf(key2).keys;
    server.current = { keys: [good, { ...encryption, use: 'enc' }] };
    await expect(verify(sign(key2))).resolves.toEqual(failure('unknown_key'));
    await expect(verify(sign(key1))).resolves.toMatchObject({ ok: true });
  });

  it.each([
    ['an empty key set', { keys: [] }],
    ['only non-RSA keys', { keys: [{ kty: 'EC', crv: 'P-256', x: 'x', y: 'y', kid: 'kid-1' }] }],
  ])('keeps the keys it holds when a refresh returns %s', async (_name, body) => {
    const { verify, server, clock } = setup();
    await expect(verify(sign(key1))).resolves.toMatchObject({ ok: true });

    server.current = body;
    clock.now += TTL_MS + 1;
    const fresh = () => sign(key1, claims({ exp: clock.now / 1000 + 600 }));
    await expect(verify(fresh())).resolves.toMatchObject({ ok: true });
    expect(server.fetch).toHaveBeenCalledTimes(2);

    await expect(verify(fresh())).resolves.toMatchObject({ ok: true });
    expect(server.fetch).toHaveBeenCalledTimes(2);
  });

  it('treats an empty first key set as unavailable rather than as no keys', async () => {
    const { verify, server } = setup({ keys: [] });
    await expect(verify(sign(key1))).rejects.toBeInstanceOf(AccessKeysUnavailableError);
    expect(server.fetch).toHaveBeenCalledTimes(1);
  });
});
