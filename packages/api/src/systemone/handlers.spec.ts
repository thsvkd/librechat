import http from 'http';
import type { TCustomConfig, TSystemOneRequest } from 'librechat-data-provider';
import type { Response } from 'express';
import type { AddressInfo } from 'net';
import type { ServerRequest } from '~/types';
import { createSystemOneHandler } from './handlers';

jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn() },
}));

type Seen = { auth?: string; path?: string; body?: unknown };
type Upstream = { status: number; body: unknown; delayMs?: number };

const request: TSystemOneRequest = {
  state: 'Ticket 4471: checkout returns HTTP 500 for every customer.',
  question: {
    type: 'choice',
    instructions: 'Which priority?',
    criteria: { p1: 'Revenue path down', p2: 'Degraded', p3: 'Cosmetic' },
  },
};

const answer = {
  model: 'local-decision-h2o',
  type: 'choice',
  choice: 'p1',
  confidence: 0.91,
  probabilities: { p1: 0.91, p2: 0.07, p3: 0.02 },
  engine: 'internal engine description',
  input_tokens: 42,
  attention_mode: 'two-way',
  latency_ms: 80,
};

let server: http.Server;
let baseURL: string;
let seen: Seen;
let upstream: Upstream;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      seen = {
        auth: req.headers.authorization,
        path: req.url,
        body: JSON.parse(Buffer.concat(chunks).toString() || 'null'),
      };
      const timer = setTimeout(() => {
        res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(upstream.body));
      }, upstream.delayMs ?? 0);
      res.on('close', () => clearTimeout(timer));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(
  () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
);

beforeEach(() => {
  seen = {};
  upstream = { status: 200, body: answer };
});

/** The handler SSRF-guards the target like speech/OCR; a private fixture host needs the same
 *  host:port exemption a deployment configures in librechat.yaml. */
const exemptFor = (url: string) => ({ allowedAddresses: [new URL(url).host] });

const systemOne = (overrides: Partial<NonNullable<TCustomConfig['systemOne']>> = {}) => ({
  enabled: true,
  baseURL,
  apiKey: 'test-key',
  timeoutMs: 2000,
  maxStateChars: 20_000,
  ...exemptFor(baseURL),
  ...overrides,
});

/** `null` leaves the config or the user out; `undefined` would take the default. */
const run = async ({
  body = request,
  config = systemOne(),
  user = { id: 'user-id' },
}: {
  body?: unknown;
  config?: ReturnType<typeof systemOne> | null;
  user?: { id: string } | null;
} = {}) => {
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const res = { status, json } as Partial<Response> as Response;
  const req = {
    body,
    user: user ?? undefined,
    config: { systemOne: config ?? undefined },
  } as unknown as ServerRequest;
  await createSystemOneHandler({ fetch })(req, res);
  return { status, json };
};

describe('createSystemOneHandler', () => {
  it('sends the question with the bearer key and returns only the public answer fields', async () => {
    const { status, json } = await run();

    expect(seen.path).toBe('/v1/decisions');
    expect(seen.auth).toBe('Bearer test-key');
    expect(seen.body).toEqual(request);
    expect(status).not.toHaveBeenCalled();
    const sent = json.mock.calls[0][0];
    expect(sent).toMatchObject({ type: 'choice', choice: 'p1', confidence: 0.91 });
    expect(sent).not.toHaveProperty('engine');
    expect(sent).not.toHaveProperty('model');
  });

  it('applies the defaults to a config that sets only the address', async () => {
    const partial = { enabled: true, baseURL, ...exemptFor(baseURL) } as ReturnType<
      typeof systemOne
    >;
    const { status } = await run({ config: partial });

    expect(status).not.toHaveBeenCalled();
    expect(seen.auth).toBeUndefined();
    expect(seen.body).toEqual(request);
  });

  it('resolves an environment reference in the address on each request', async () => {
    process.env.SYSTEM_ONE_TEST_URL = `${baseURL}/`;
    try {
      const { status } = await run({ config: systemOne({ baseURL: '${SYSTEM_ONE_TEST_URL}' }) });
      expect(status).not.toHaveBeenCalled();
      expect(seen.path).toBe('/v1/decisions');
    } finally {
      delete process.env.SYSTEM_ONE_TEST_URL;
    }
  });

  it('reports an address or key the environment leaves unusable as unavailable', async () => {
    for (const unusable of [
      { baseURL: '${SYSTEM_ONE_TEST_UNSET_URL}' },
      { baseURL: 'not a url' },
      { apiKey: '${SYSTEM_ONE_TEST_UNSET_KEY}' },
    ]) {
      const { status, json } = await run({ config: systemOne(unusable) });
      expect(status).toHaveBeenCalledWith(502);
      expect(json).toHaveBeenCalledWith({ code: 'unavailable' });
    }
    expect(seen.path).toBeUndefined();
  });

  it('resolves an environment reference in the key on each request', async () => {
    process.env.SYSTEM_ONE_TEST_KEY = 'from-env';
    try {
      await run({ config: systemOne({ apiKey: '${SYSTEM_ONE_TEST_KEY}' }) });
      expect(seen.auth).toBe('Bearer from-env');
    } finally {
      delete process.env.SYSTEM_ONE_TEST_KEY;
    }
  });

  it('is unavailable when it is off or has no service address', async () => {
    for (const config of [null, systemOne({ enabled: false }), systemOne({ baseURL: undefined })]) {
      const { status, json } = await run({ config });
      expect(status).toHaveBeenCalledWith(404);
      expect(json).toHaveBeenCalledWith({ code: 'disabled' });
    }
    expect(seen.path).toBeUndefined();
  });

  it('rejects a request without a signed-in user', async () => {
    const { status } = await run({ user: null });
    expect(status).toHaveBeenCalledWith(401);
    expect(seen.path).toBeUndefined();
  });

  it.each([
    ['an empty record', { ...request, state: '  ' }],
    ['one option', { ...request, question: { ...request.question, criteria: { p1: 'only' } } }],
    ['an unknown question type', { ...request, question: { type: 'box', instructions: 'x' } }],
    ['a missing question', { state: 'record' }],
  ])('rejects %s before calling the service', async (_name, body) => {
    const { status, json } = await run({ body });
    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({ code: 'invalid_request' });
    expect(seen.path).toBeUndefined();
  });

  it('rejects a record over the configured length', async () => {
    const { status, json } = await run({ config: systemOne({ maxStateChars: 10 }) });
    expect(status).toHaveBeenCalledWith(413);
    expect(json).toHaveBeenCalledWith({ code: 'too_long' });
    expect(seen.path).toBeUndefined();
  });

  it.each([
    [400, 400, 'invalid_request'],
    [422, 400, 'invalid_request'],
    [429, 429, 'busy'],
    [401, 502, 'unavailable'],
    [500, 502, 'unavailable'],
  ])(
    'maps a service status %i to %i %s without its message',
    async (upstreamStatus, code, name) => {
      upstream = {
        status: upstreamStatus,
        body: { error: { message: 'secret detail from service' } },
      };
      const { status, json } = await run();
      expect(status).toHaveBeenCalledWith(code);
      expect(json).toHaveBeenCalledWith({ code: name });
    },
  );

  it('reports an answer it cannot read as unavailable', async () => {
    upstream = { status: 200, body: { type: 'choice' } };
    const { status, json } = await run();
    expect(status).toHaveBeenCalledWith(502);
    expect(json).toHaveBeenCalledWith({ code: 'unavailable' });
  });

  it('times out a slow service', async () => {
    upstream = { status: 200, body: answer, delayMs: 1500 };
    const { status, json } = await run({ config: systemOne({ timeoutMs: 1000 }) });
    expect(status).toHaveBeenCalledWith(504);
    expect(json).toHaveBeenCalledWith({ code: 'timeout' });
  });

  it('reports an unreachable service as unavailable', async () => {
    const { status, json } = await run({
      config: systemOne({
        baseURL: 'http://127.0.0.1:1',
        allowedAddresses: ['127.0.0.1:1'],
      }),
    });
    expect(status).toHaveBeenCalledWith(502);
    expect(json).toHaveBeenCalledWith({ code: 'unavailable' });
  });
});

describe('System1 media validation', () => {
  it('refuses a GPU the configured service does not advertise', async () => {
    const { status } = await run({ body: { ...request, device: 'gpu' } });
    expect(status).toHaveBeenCalledWith(400);
    expect(seen.path).toBeUndefined();
  });
  it('keeps device and image attachments on a supported request', async () => {
    const body = {
      ...request,
      device: 'gpu',
      images: ['data:image/png;base64,aGVsbG8='],
    } as TSystemOneRequest;
    const { status } = await run({ body, config: systemOne({ devices: ['cpu', 'gpu'] }) });
    expect(status).not.toHaveBeenCalled();
    expect(seen.body).toEqual(body);
  });
  it('enforces the configured attachment count before sending any bytes', async () => {
    const { status } = await run({
      body: {
        ...request,
        images: ['data:image/png;base64,aGVsbG8=', 'data:image/png;base64,aGVsbG8='],
      },
      config: systemOne({ maxImages: 1 }),
    });
    expect(status).toHaveBeenCalledWith(413);
    expect(seen.path).toBeUndefined();
  });
});
