import http from 'http';
import dns from 'node:dns';
import express from 'express';
import { Agent } from 'undici';
import request from 'supertest';
import dnsPromises from 'node:dns/promises';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import type { VoiceFetch } from './handlers';
import { getVoiceCapability, resolveVoice } from './config';
import { excludeVoiceBodyParser } from './body';
import { createVoiceRouter } from './handlers';

jest.mock('@librechat/data-schemas', () => ({ logger: { warn: jest.fn() } }));

let server: http.Server;
let baseURL: string;
let seen: { path?: string; body?: string; auth?: string };
let requireISOLanguage = false;
let upstreamClosed: (() => void) | undefined;
let reply: { status: number; body: string | Buffer; contentType: string; delay?: number };
const wave = Buffer.from('RIFF0000WAVEfmt ');
beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      seen = {
        path: req.url,
        body: Buffer.concat(chunks).toString(),
        auth: req.headers.authorization,
      };
      const language = /name="language"\r\n\r\n([^\r]*)/.exec(seen.body ?? '')?.[1];
      if (requireISOLanguage && language != null && !/^[a-z]{2}$/.test(language)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'language must be ISO-639-1' }));
        return;
      }
      const timer = setTimeout(() => {
        res.writeHead(reply.status, { 'Content-Type': reply.contentType });
        res.end(reply.body);
      }, reply.delay ?? 0);
      res.on('close', () => {
        clearTimeout(timer);
        upstreamClosed?.();
      });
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
  requireISOLanguage = false;
  upstreamClosed = undefined;
  seen = {};
  reply = { status: 200, body: wave, contentType: 'audio/wav' };
});
const config = () => ({
  enabled: true,
  baseURL,
  apiKey: 'secret-key',
  allowedAddresses: [new URL(baseURL).host],
});
function app(voice: object = config(), authenticated = true, transport: VoiceFetch = fetch) {
  const app = express();
  app.use(excludeVoiceBodyParser(express.json({ limit: '3mb' })));
  app.use(excludeVoiceBodyParser(express.urlencoded({ extended: true, limit: '3mb' })));
  app.use((req, _res, next) => {
    Object.assign(req, { user: authenticated ? { id: 'user' } : undefined, config: { voice } });
    next();
  });
  app.use('/api/voice', createVoiceRouter({ fetch: transport }));
  app.use(createVoiceRouter({ fetch: transport }));
  return app;
}
const speech = { input: '안녕하세요', language: 'ko' };
describe('voice proxy', () => {
  it('defaults CPU, maps GPU on the server and returns WAV', async () => {
    const cpu = await request(app()).post('/speech').send(speech);
    expect(cpu.status).toBe(200);
    expect(cpu.headers['content-type']).toContain('audio/wav');
    expect(seen.path).toBe('/v1/audio/speech');
    expect(seen.auth).toBe('Bearer secret-key');
    expect(JSON.parse(seen.body!)).toEqual({
      ...speech,
      model: 'tts',
      voice: 'alloy',
      response_format: 'wav',
    });
    await request(app())
      .post('/speech')
      .send({ ...speech, device: 'gpu' });
    expect(JSON.parse(seen.body!).model).toBe('tts-hq');
  });
  it('transcribes a transient multipart upload with CPU/GPU mapping', async () => {
    reply = {
      status: 200,
      body: JSON.stringify({ text: 'hello', secret: 'hidden' }),
      contentType: 'application/json',
    };
    const response = await request(app())
      .post('/transcriptions')
      .field('device', 'gpu')
      .field('language', 'auto')
      .attach('file', wave, 'clip.wav');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ text: 'hello' });
    expect(seen.body).toContain('asr-hq');
    expect(seen.body).toContain('name="file"');
    expect(seen.body).toContain('filename="audio.wav"');
  });
  it.each([
    { device: undefined, language: undefined, model: 'asr' },
    { device: 'cpu', language: 'auto', model: 'asr' },
    { device: 'gpu', language: 'auto', model: 'asr-hq' },
  ])(
    'omits upstream auto-detection language for device=$device language=$language',
    async ({ device, language, model }) => {
      requireISOLanguage = true;
      reply = {
        status: 200,
        body: JSON.stringify({ text: 'automatically detected transcript' }),
        contentType: 'application/json',
      };
      const operation = request(app()).post('/transcriptions');
      if (device != null) {
        operation.field('device', device);
      }
      if (language != null) {
        operation.field('language', language);
      }
      const response = await operation.attach('file', wave, 'clip.wav');
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ text: 'automatically detected transcript' });
      expect(seen.body).not.toContain('name="language"');
      expect(seen.body).toContain(`name="model"\r\n\r\n${model}\r\n`);
    },
  );
  it.each([
    { device: 'cpu', language: 'ko' },
    { device: 'cpu', language: 'en' },
    { device: 'gpu', language: 'ko' },
    { device: 'gpu', language: 'en' },
  ])(
    'forwards explicit ISO language=$language for device=$device',
    async ({ device, language }) => {
      requireISOLanguage = true;
      reply = {
        status: 200,
        body: JSON.stringify({ text: 'explicit language transcript' }),
        contentType: 'application/json',
      };
      const response = await request(app())
        .post('/transcriptions')
        .field('device', device)
        .field('language', language)
        .attach('file', wave, 'clip.wav');
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ text: 'explicit language transcript' });
      expect(seen.body).toContain(`name="language"\r\n\r\n${language}\r\n`);
    },
  );
  it('requires authentication and disabled-by-default configuration', async () => {
    expect((await request(app({}, false)).post('/speech').send(speech)).status).toBe(401);
    expect((await request(app({})).post('/speech').send(speech)).body).toEqual({
      code: 'disabled',
    });
  });
  it('rejects client model/URL overrides, invalid devices and excessive input', async () => {
    for (const extra of [
      { model: 'arbitrary' },
      { baseURL: 'http://elsewhere' },
      { device: 'other' },
    ]) {
      expect(
        (
          await request(app())
            .post('/speech')
            .send({ ...speech, ...extra })
        ).status,
      ).toBe(400);
    }
    expect(
      (
        await request(app({ ...config(), maxInputChars: 2 }))
          .post('/speech')
          .send(speech)
      ).status,
    ).toBe(413);
    expect(seen).toEqual({});
  });
  it('bounds upload before contacting the provider', async () => {
    const response = await request(app({ ...config(), maxUploadBytes: 8 }))
      .post('/transcriptions')
      .attach('file', wave, 'clip.wav');
    expect(response.status).toBe(413);
    expect(seen).toEqual({});
  });
  it('blocks private addresses without explicit exemption', async () => {
    expect(
      (
        await request(app({ ...config(), allowedAddresses: [] }))
          .post('/speech')
          .send(speech)
      ).body,
    ).toEqual({ code: 'unavailable' });
    expect(seen).toEqual({});
  });
  it('refuses redirects and never forwards provider errors', async () => {
    reply = { status: 500, body: 'secret-key submitted private text', contentType: 'text/plain' };
    expect((await request(app()).post('/speech').send(speech)).body).toEqual({
      code: 'unavailable',
    });
    reply.status = 302;
    expect((await request(app()).post('/speech').send(speech)).body).toEqual({
      code: 'unavailable',
    });
  });
  it('bounds binary output and rejects non-WAV success payloads', async () => {
    expect(
      (
        await request(app({ ...config(), maxResponseBytes: 8 }))
          .post('/speech')
          .send(speech)
      ).body,
    ).toEqual({ code: 'unavailable' });
    reply = { status: 200, body: '<html>provider error</html>', contentType: 'text/html' };
    expect((await request(app()).post('/speech').send(speech)).body).toEqual({
      code: 'unavailable',
    });
  });
  it('aborts upstream processing when the browser disconnects', async () => {
    reply.delay = 10000;
    let dispatcher: Agent | undefined;
    const transport: VoiceFetch = (input, init) => {
      dispatcher = init.dispatcher;
      return fetch(input, init);
    };
    const proxy: Server = await new Promise((resolve) => {
      const instance = app(config(), true, transport).listen(0, '127.0.0.1', () =>
        resolve(instance),
      );
    });
    const controller = new AbortController();
    let closed = false;
    upstreamClosed = () => {
      closed = true;
    };
    const pending = fetch(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}/speech`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(speech),
      signal: controller.signal,
    }).catch(() => undefined);
    try {
      for (let attempt = 0; attempt < 200 && !seen.path; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(seen.path).toBe('/v1/audio/speech');
      controller.abort();
      await pending;
      for (let attempt = 0; attempt < 200 && !closed; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(closed).toBe(true);
      expect(dispatcher?.destroyed).toBe(true);
    } finally {
      controller.abort();
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });
  it('times out an unfinished upload without contacting the provider', async () => {
    const proxy: Server = await new Promise((resolve) => {
      const instance = app({ ...config(), timeoutMs: 1000 }).listen(0, '127.0.0.1', () =>
        resolve(instance),
      );
    });
    let client: http.ClientRequest | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await new Promise<{ status?: number; body: string }>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('upload did not time out')), 2500);
        client = http.request(
          {
            host: '127.0.0.1',
            port: (proxy.address() as AddressInfo).port,
            path: '/transcriptions',
            method: 'POST',
            headers: { 'Content-Type': 'multipart/form-data; boundary=voice-test' },
          },
          (res) => {
            let body = '';
            res.on('data', (chunk) => {
              body += chunk.toString();
            });
            res.on('end', () => resolve({ status: res.statusCode, body }));
          },
        );
        client.on('error', reject);
        client.write(
          '--voice-test\r\nContent-Disposition: form-data; name="file"; filename="clip.wav"\r\nContent-Type: audio/wav\r\n\r\nRIFF',
        );
      });
      expect(response.status).toBe(504);
      expect(JSON.parse(response.body)).toEqual({ code: 'timeout' });
      expect(seen).toEqual({});
    } finally {
      clearTimeout(timer);
      client?.destroy();
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });
  it('bounds incomplete JSON ingestion from the mounted route, preserving other JSON routes', async () => {
    const fixture = app({ ...config(), timeoutMs: 1000 });
    fixture.post('/ordinary', (req, res) => {
      res.json(req.body);
    });
    expect((await request(fixture).post('/ordinary').send({ ordinary: true })).body).toEqual({
      ordinary: true,
    });
    const proxy: Server = await new Promise((resolve) => {
      const instance = fixture.listen(0, '127.0.0.1', () => resolve(instance));
    });
    let client: http.ClientRequest | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = Date.now();
    try {
      const response = await new Promise<{ status?: number; body: string }>((resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('JSON ingestion exceeded the voice deadline')),
          2000,
        );
        client = http.request(
          {
            host: '127.0.0.1',
            port: (proxy.address() as AddressInfo).port,
            path: '/api/voice/speech',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
          },
          (res) => {
            let body = '';
            res.on('data', (chunk) => {
              body += chunk.toString();
            });
            res.on('end', () => resolve({ status: res.statusCode, body }));
          },
        );
        client.on('error', reject);
        client.write('{"input":"unfinished');
      });
      expect(response.status).toBe(504);
      expect(JSON.parse(response.body)).toEqual({ code: 'timeout' });
      expect(Date.now() - started).toBeLessThan(1800);
      expect(seen).toEqual({});
    } finally {
      clearTimeout(timer);
      client?.destroy();
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });
  it('rejects rebound private connection addresses before transmitting the key or content', async () => {
    jest
      .spyOn(dnsPromises, 'lookup')
      .mockResolvedValue([{ address: '8.8.8.8', family: 4 }] as never);
    jest.spyOn(dns, 'lookup').mockImplementation(((
      _hostname: string,
      options: { all?: boolean },
      callback: (
        error: NodeJS.ErrnoException | null,
        address: string | dns.LookupAddress[],
        family?: number,
      ) => void,
    ) => {
      callback(null, options.all ? [{ address: '127.0.0.1', family: 4 }] : '127.0.0.1', 4);
    }) as never);
    try {
      const response = await request(
        app({
          ...config(),
          baseURL: baseURL.replace('127.0.0.1', 'rebound.example.com'),
          allowedAddresses: [],
        }),
      )
        .post('/api/voice/speech')
        .send(speech);
      expect(response.status).toBe(502);
      expect(response.body).toEqual({ code: 'unavailable' });
      expect(seen).toEqual({});
    } finally {
      jest.restoreAllMocks();
    }
  });
  it('applies hostname exemptions only on their configured connection port', async () => {
    jest.spyOn(dns, 'lookup').mockImplementation(((
      _hostname: string,
      options: { all?: boolean },
      callback: (
        error: NodeJS.ErrnoException | null,
        address: string | dns.LookupAddress[],
        family?: number,
      ) => void,
    ) => {
      callback(null, options.all ? [{ address: '127.0.0.1', family: 4 }] : '127.0.0.1', 4);
    }) as never);
    const privateURL = baseURL.replace('127.0.0.1', 'audio.example.com');
    try {
      expect(
        (
          await request(
            app({ ...config(), baseURL: privateURL, allowedAddresses: [new URL(privateURL).host] }),
          )
            .post('/api/voice/speech')
            .send(speech)
        ).status,
      ).toBe(200);
      seen = {};
      expect(
        (
          await request(
            app({ ...config(), baseURL: privateURL, allowedAddresses: ['audio.example.com:1'] }),
          )
            .post('/api/voice/speech')
            .send(speech)
        ).body,
      ).toEqual({ code: 'unavailable' });
      expect(seen).toEqual({});
    } finally {
      jest.restoreAllMocks();
    }
  });
  it('responds on deadline when DNS resolution never completes', async () => {
    let releasePreflight: () => void = () => undefined;
    let releaseConnection: () => void = () => undefined;
    jest.spyOn(dnsPromises, 'lookup').mockImplementation(
      () =>
        new Promise((resolve) => {
          releasePreflight = () => resolve([{ address: '8.8.8.8', family: 4 }] as never);
        }),
    );
    jest.spyOn(dns, 'lookup').mockImplementation(((
      _hostname: string,
      _options: object,
      callback: (error: NodeJS.ErrnoException | null, address: string, family?: number) => void,
    ) => {
      releaseConnection = () =>
        callback(Object.assign(new Error('lookup cancelled'), { code: 'ECANCELLED' }), '', 0);
    }) as never);
    let dispatcher: Agent | undefined;
    const transport: VoiceFetch = (input, init) => {
      dispatcher = init.dispatcher;
      return fetch(input, init);
    };
    const started = Date.now();
    try {
      const response = await request(
        app(
          {
            ...config(),
            timeoutMs: 1000,
            baseURL: baseURL.replace('127.0.0.1', 'stalled.example.com'),
            allowedAddresses: [],
          },
          true,
          transport,
        ),
      )
        .post('/api/voice/speech')
        .send(speech)
        .timeout({ response: 1800, deadline: 2000 });
      expect(response.status).toBe(504);
      expect(response.body).toEqual({ code: 'timeout' });
      expect(Date.now() - started).toBeLessThan(1600);
      expect(dispatcher?.destroyed).toBe(true);
      expect(seen).toEqual({});
    } finally {
      releasePreflight();
      releaseConnection();
      jest.restoreAllMocks();
    }
  });
  it('destroys its per-request dispatcher after success and provider failure', async () => {
    const dispatchers: Agent[] = [];
    const fixture = express();
    fixture.use((req, _res, next) => {
      Object.assign(req, { user: { id: 'user' }, config: { voice: config() } });
      next();
    });
    fixture.use(
      createVoiceRouter({
        fetch: (input, init) => {
          const dispatcher = init.dispatcher;
          if (dispatcher) {
            dispatchers.push(dispatcher);
          }
          return fetch(input, init);
        },
      }),
    );
    await request(fixture).post('/speech').send(speech);
    reply.status = 500;
    await request(fixture).post('/speech').send(speech);
    expect(dispatchers).toHaveLength(2);
    for (const dispatcher of dispatchers) {
      for (let attempt = 0; attempt < 100 && !dispatcher.destroyed; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(dispatcher.destroyed).toBe(true);
    }
  });
  it('returns a stable timeout code', async () => {
    reply.delay = 1500;
    expect(
      (
        await request(app({ ...config(), timeoutMs: 1000 }))
          .post('/speech')
          .send(speech)
      ).body,
    ).toEqual({ code: 'timeout' });
  });
  it('exposes only public capability and resolves environment references', () => {
    process.env.VOICE_TEST_KEY = 'test-secret';
    const raw = { ...config(), apiKey: '${VOICE_TEST_KEY}' };
    expect(resolveVoice(raw)).toMatchObject({ ok: true, value: { apiKey: 'test-secret' } });
    expect(getVoiceCapability(raw)).toEqual({
      enabled: true,
      maxUploadBytes: 95 * 1024 * 1024,
      maxInputChars: 4000,
      timeoutMs: 90000,
    });
    expect(getVoiceCapability({})).toEqual({ enabled: false });
    expect(resolveVoice({ ...raw, baseURL: 'https://user:password@example.com' }).ok).toBe(false);
    delete process.env.VOICE_TEST_KEY;
  });
});
