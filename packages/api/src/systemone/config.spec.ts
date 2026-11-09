import { resolveSystemOne, getSystemOneCapability } from './config';

const on = { enabled: true, baseURL: 'http://127.0.0.1:8742', apiKey: 'plain-key' };

describe('resolveSystemOne', () => {
  afterEach(() => {
    delete process.env.SYSTEM_ONE_SPEC_URL;
    delete process.env.SYSTEM_ONE_SPEC_KEY;
  });

  it.each([
    ['no section', undefined],
    ['an empty section', {}],
    ['a section that is off', { ...on, enabled: false }],
    ['no address', { enabled: true }],
    ['an unreadable section', { enabled: 'yes' }],
  ])('is disabled with %s', (_name, raw) => {
    expect(resolveSystemOne(raw)).toEqual({ ok: false, error: { code: 'disabled' } });
  });

  it('keeps a literal address and key, with the defaults filled in', () => {
    expect(resolveSystemOne({ ...on, baseURL: 'http://127.0.0.1:8742/' })).toEqual({
      ok: true,
      value: {
        enabled: true,
        baseURL: 'http://127.0.0.1:8742',
        apiKey: 'plain-key',
        timeoutMs: 30_000,
        maxStateChars: 20_000,
        devices: ['cpu'],
        maxImages: 4,
        maxImageBytes: 393216,
      },
    });
  });

  it('resolves environment references in the address and the key', () => {
    process.env.SYSTEM_ONE_SPEC_URL = 'http://h2o.internal:8742';
    process.env.SYSTEM_ONE_SPEC_KEY = 'key-from-env';
    const resolved = resolveSystemOne({
      enabled: true,
      baseURL: '${SYSTEM_ONE_SPEC_URL}',
      apiKey: '${SYSTEM_ONE_SPEC_KEY}',
    });
    expect(resolved).toMatchObject({
      ok: true,
      value: { baseURL: 'http://h2o.internal:8742', apiKey: 'key-from-env' },
    });
  });

  it('works without a key', () => {
    expect(resolveSystemOne({ enabled: true, baseURL: on.baseURL })).toMatchObject({
      ok: true,
      value: { apiKey: undefined },
    });
  });

  it.each([
    ['an address variable the environment lacks', { ...on, baseURL: '${SYSTEM_ONE_SPEC_URL}' }],
    ['an address that is no URL', { ...on, baseURL: 'not a url' }],
  ])('reports %s', (_name, raw) => {
    expect(resolveSystemOne(raw)).toEqual({ ok: false, error: { code: 'bad_address' } });
  });

  it('reports a key variable the environment lacks', () => {
    expect(resolveSystemOne({ ...on, apiKey: '${SYSTEM_ONE_SPEC_KEY}' })).toEqual({
      ok: false,
      error: { code: 'bad_key' },
    });
  });
});

describe('public System1 capabilities', () => {
  it('publishes only device and attachment limits', () => {
    expect(typeof getSystemOneCapability).toBe('function');
    expect(
      getSystemOneCapability({
        enabled: true,
        baseURL: 'https://h2o.test',
        apiKey: 'secret',
        devices: ['cpu', 'gpu'],
        maxImages: 2,
        maxImageBytes: 12345,
      }),
    ).toEqual({
      systemOneEnabled: true,
      systemOneDevices: ['cpu', 'gpu'],
      systemOneImageLimits: { maxImages: 2, maxImageBytes: 12345 },
    });
  });
});
