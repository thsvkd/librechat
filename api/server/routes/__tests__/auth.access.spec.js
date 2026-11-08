/**
 * POST /api/auth/access through the real auth router: librechat.yaml from CONFIG_PATH, real
 * models on mongodb-memory-server, the real session issuer and ban check. Only the outbound fetch
 * of the Access signing keys is replaced, since that is a call to Cloudflare.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const yaml = require('js-yaml');
const jwt = require('jsonwebtoken');
const { generateKeyPairSync } = require('crypto');
const { MongoMemoryServer } = require('mongodb-memory-server');

const TEAM = 'https://team.cloudflareaccess.com';
const AUD = 'a'.repeat(64);
/** Above the few requests the other tests send from the default address. */
const LOGIN_MAX = 6;
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'kid-1', alg: 'RS256' }] };

const mockKeyFetch = jest.fn();
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  createHardenedOAuthFetch: () => mockKeyFetch,
}));

const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'librechat-access-login-'));
const configPath = path.join(configDir, 'librechat.yaml');
const savedEnv = { ...process.env };

let express;
let request;
let mongoose;
let schemas;
let api;
let mongo;
let owner;

const sign = (overrides = {}) =>
  jwt.sign(
    {
      aud: [AUD],
      iss: TEAM,
      email: 'Owner@Example.com',
      sub: 'access-sub',
      type: 'app',
      exp: Math.floor(Date.now() / 1000) + 3600,
      ...overrides,
    },
    privateKey,
    { algorithm: 'RS256', keyid: 'kid-1' },
  );

function buildApp() {
  const app = express();
  app.use(express.json());
  /** checkBan assigns `req.ip`; Express 5 defines it as a getter, which only Babel's strict mode
   *  turns into a throw. An own writable property keeps the real ban check running here. */
  app.use((req, _res, next) => {
    /** `x-test-ip` gives the rate-limit test its own client address. */
    const ip = req.get('x-test-ip') ?? req.ip;
    Object.defineProperty(req, 'ip', { value: ip, writable: true, configurable: true });
    next();
  });
  app.use('/api/auth', api.preAuthTenantMiddleware, require('../auth'));
  /** The cookies the OpenID callback sets for the same user (OPENID_REUSE_TOKENS off). */
  app.get(
    '/oidc-callback',
    async (req, _res, next) => {
      req.user = await mongoose.models.User.findById(owner._id).lean();
      next();
    },
    require('~/server/controllers/auth/oauth').createOAuthHandler('http://localhost:3080/c/new'),
  );
  app.use(api.ErrorController);
  return app;
}

/** Cookie names and attributes, without values or expiry. */
const cookieShapes = (res) =>
  (res.headers['set-cookie'] ?? [])
    .map((cookie) => {
      const [pair, ...attrs] = cookie.split(';').map((part) => part.trim());
      const shape = attrs.filter((attr) => !/^(expires|max-age)=/i.test(attr)).sort();
      return [pair.split('=')[0], ...shape].join('; ');
    })
    .sort();

describe('POST /api/auth/access', () => {
  let app;

  beforeAll(async () => {
    process.env.CONFIG_PATH = configPath;
    process.env.LOGIN_MAX = String(LOGIN_MAX);
    process.env.DOMAIN_CLIENT = 'http://localhost:3080';
    process.env.DOMAIN_SERVER = 'http://localhost:3080';
    delete process.env.OPENID_REUSE_TOKENS;
    fs.writeFileSync(
      configPath,
      yaml.dump({
        version: '1.3.0',
        accessLogin: { enabled: true, teamDomain: TEAM, audience: AUD },
      }),
    );
    jest.resetModules();
    express = require('express');
    request = require('supertest');
    mongoose = require('mongoose');
    schemas = require('@librechat/data-schemas');
    api = require('@librechat/api');
    mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
    await mongoose.connect(mongo.getUri());
    schemas.createModels(mongoose);
    await schemas.runAsSystem(() => require('~/models').initializeRoles());
    app = buildApp();
  }, 180000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongo?.stop();
    process.env = savedEnv;
    fs.rmSync(configDir, { recursive: true, force: true });
  }, 180000);

  beforeEach(async () => {
    mockKeyFetch.mockReset();
    mockKeyFetch.mockImplementation(async () => new Response(JSON.stringify(jwks)));
    await mongoose.models.User.deleteMany({});
    await mongoose.models.Session.deleteMany({});
    owner = await mongoose.models.User.create({
      email: 'owner@example.com',
      username: 'owner',
      name: 'Owner',
      provider: 'openid',
      openidId: 'oidc-subject',
      emailVerified: true,
      role: 'ADMIN',
    });
  });

  it('issues the session an OpenID sign-in issues, with the same cookies', async () => {
    const res = await request(app).post('/api/auth/access').set('Cf-Access-Jwt-Assertion', sign());

    expect(res.status).toBe(200);
    expect(typeof res.body.token).toBe('string');
    expect(jwt.verify(res.body.token, process.env.JWT_SECRET)).toMatchObject({
      id: String(owner._id),
    });
    expect(res.body.user).toMatchObject({ email: 'owner@example.com', role: 'ADMIN' });
    expect(await mongoose.models.Session.countDocuments({ user: owner._id })).toBe(1);

    const oidc = await request(app).get('/oidc-callback');
    expect(oidc.status).toBe(302);
    expect(cookieShapes(res)).toEqual(cookieShapes(oidc));
    expect(cookieShapes(res).map((shape) => shape.split(';')[0])).toEqual(
      expect.arrayContaining(['refreshToken', 'token_provider']),
    );
  });

  it('refuses an unknown email with 403 and creates no account or session', async () => {
    const res = await request(app)
      .post('/api/auth/access')
      .set('Cf-Access-Jwt-Assertion', sign({ email: 'stranger@example.com' }));

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ code: 'access_forbidden' });
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(await mongoose.models.User.countDocuments()).toBe(1);
    expect(await mongoose.models.Session.countDocuments()).toBe(0);
  });

  it('answers 401 access_missing without the header and issues no session', async () => {
    const res = await request(app).post('/api/auth/access');

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ code: 'access_missing' });
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(mockKeyFetch).not.toHaveBeenCalled();
  });

  it('refuses a banned account', async () => {
    const { ViolationTypes } = require('librechat-data-provider');
    const banLogs = require('~/cache/getLogStores')(ViolationTypes.BAN);
    await banLogs.set(String(owner._id), { type: 'ban', expiresAt: Date.now() + 3_600_000 });

    const res = await request(app).post('/api/auth/access').set('Cf-Access-Jwt-Assertion', sign());

    expect(res.status).toBe(403);
    expect(res.body.token).toBeUndefined();
    expect(await mongoose.models.Session.countDocuments()).toBe(0);
    await banLogs.delete(String(owner._id));
  });

  it('refuses a cross-origin request before verifying anything', async () => {
    const res = await request(app)
      .post('/api/auth/access')
      .set('Origin', 'https://evil.example')
      .set('Cf-Access-Jwt-Assertion', sign());

    expect(res.status).toBe(403);
    expect(mockKeyFetch).not.toHaveBeenCalled();
    expect(await mongoose.models.Session.countDocuments()).toBe(0);
  });

  it('refuses a cross-site fetch before verifying anything', async () => {
    const res = await request(app)
      .post('/api/auth/access')
      .set('Sec-Fetch-Site', 'cross-site')
      .set('Cf-Access-Jwt-Assertion', sign());

    expect(res.status).toBe(403);
    expect(mockKeyFetch).not.toHaveBeenCalled();
    expect(await mongoose.models.Session.countDocuments()).toBe(0);
  });

  it('is behind the login rate limiter', async () => {
    const send = () => request(app).post('/api/auth/access').set('x-test-ip', '203.0.113.9');
    for (let i = 0; i < LOGIN_MAX; i++) {
      expect((await send()).status).toBe(401);
    }
    expect((await send()).status).toBe(429);
  });

  it('answers only POST', async () => {
    const res = await request(app).get('/api/auth/access').set('Cf-Access-Jwt-Assertion', sign());
    expect(res.status).toBe(404);
  });
});
