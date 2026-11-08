import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { logger, createMethods, createModels } from '@librechat/data-schemas';
import type { AppConfig, IUser } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { AccessKeyFetch } from './jwks';
import { AUD, TEAM, NOW_MS, sign, claims, jwksOf, makeKey, keyServer } from './__fixtures__/keys';
import { createAccessLogin, resolveAccessLogin } from './login';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const key = makeKey('kid-1');
const enabled = { enabled: true, teamDomain: TEAM, audience: AUD };

let mongoServer: MongoMemoryServer;
let findUser: ReturnType<typeof createMethods>['findUser'];
let owner: IUser;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  ({ findUser } = createMethods(mongoose));
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  jest.clearAllMocks();
  await mongoose.models.User.deleteMany({});
  /** The owner as the OpenID migration left it: provider `openid` with that IdP's subject. */
  owner = (
    await mongoose.models.User.create({
      email: 'owner@example.com',
      username: 'owner',
      name: 'Owner',
      provider: 'openid',
      openidId: 'oidc-subject',
      emailVerified: true,
      password: 'hashed-secret',
      role: 'ADMIN',
    })
  ).toObject();
});

function buildApp({
  accessLogin = enabled as unknown,
  allowedDomains,
  fetch = keyServer(jwksOf(key)).fetch,
}: { accessLogin?: unknown; allowedDomains?: string[]; fetch?: AccessKeyFetch } = {}) {
  const setAuthTokens = jest.fn(async (_userId: unknown, res: Response) => {
    res.cookie('refreshToken', 'session-refresh');
    return 'app-token';
  });
  const access = createAccessLogin({
    getAppConfig: async () =>
      ({ accessLogin, registration: { allowedDomains } }) as unknown as AppConfig,
    findUser,
    setAuthTokens,
    fetch,
    now: () => NOW_MS,
  });
  const app = express();
  app.post('/api/auth/access', access.requireEnabled, access.authenticate, access.issueSession);
  return { app, setAuthTokens };
}

const post = (app: express.Express, token?: string) => {
  const req = request(app).post('/api/auth/access');
  return token == null ? req : req.set('Cf-Access-Jwt-Assertion', token);
};

const loggedText = () =>
  JSON.stringify(
    [logger.info, logger.warn, logger.error, logger.debug].map(
      (fn) => (fn as jest.Mock).mock.calls,
    ),
  );

describe('createAccessLogin', () => {
  it('signs the existing account in with the session an OpenID sign-in issues', async () => {
    const { app, setAuthTokens } = buildApp();
    const res = await post(app, sign(key));

    expect(res.status).toBe(200);
    expect(res.body.token).toBe('app-token');
    expect(res.body.user).toMatchObject({ email: 'owner@example.com', role: 'ADMIN' });
    expect(res.body.user.password).toBeUndefined();
    expect(setAuthTokens).toHaveBeenCalledTimes(1);
    const [userId, , session, req] = setAuthTokens.mock.calls[0] as unknown as [
      unknown,
      Response,
      null,
      Request & { user?: IUser },
    ];
    expect(String(userId)).toBe(String(owner._id));
    expect(session).toBeNull();
    expect(req.user?.id).toBe(String(owner._id));
    expect(res.headers['set-cookie']).toEqual([expect.stringContaining('refreshToken=')]);
  });

  it('maps the asserted email to the migrated OpenID account whatever its case or subject', async () => {
    const { app } = buildApp();
    const res = await post(app, sign(key, claims({ email: 'OWNER@EXAMPLE.COM', sub: 'other' })));

    expect(res.status).toBe(200);
    expect(res.body.user._id).toBe(String(owner._id));
    const stored = await mongoose.models.User.findById(owner._id).lean<IUser>();
    expect(stored).toMatchObject({ provider: 'openid', openidId: 'oidc-subject', role: 'ADMIN' });
    expect(await mongoose.models.User.countDocuments()).toBe(1);
  });

  it.each([
    ['a local password account', { provider: 'local' }],
    ['an LDAP account', { provider: 'ldap' }],
    ['an account with no provider', { provider: null }],
    ['a Google account', { provider: 'google' }],
    ['a SAML account', { provider: 'saml' }],
    ['an OpenID account with two-factor on', { provider: 'openid', twoFactorEnabled: true }],
  ])('refuses %s: an email alone never signs it in', async (_name, fields) => {
    await mongoose.models.User.updateOne({ _id: owner._id }, { $set: fields });
    const { app, setAuthTokens } = buildApp();
    const res = await post(app, sign(key));

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ code: 'access_forbidden' });
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(setAuthTokens).not.toHaveBeenCalled();
    expect(loggedText()).toContain(String(owner._id));
    expect(loggedText()).not.toContain('owner@example.com');
  });

  it('refuses the Kelvin-sign lookalike of an existing account before looking it up', async () => {
    await mongoose.models.User.create({
      email: 'admkin@example.com',
      username: 'admkin',
      provider: 'openid',
      openidId: 'admin-subject',
      role: 'ADMIN',
    });
    const { app, setAuthTokens } = buildApp();
    const res = await post(app, sign(key, claims({ email: 'admKin@example.com' })));

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ code: 'access_invalid' });
    expect(setAuthTokens).not.toHaveBeenCalled();
  });

  it('never takes a role from the token', async () => {
    await mongoose.models.User.updateOne({ _id: owner._id }, { role: 'USER' });
    const { app } = buildApp();
    const res = await post(app, sign(key, claims({ role: 'ADMIN', roles: ['ADMIN'] })));

    expect(res.status).toBe(200);
    expect(res.body.user.role).toBe('USER');
  });

  it('refuses an email no account has, and creates none', async () => {
    const { app, setAuthTokens } = buildApp();
    const res = await post(app, sign(key, claims({ email: 'stranger@example.com' })));

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ code: 'access_forbidden' });
    expect(setAuthTokens).not.toHaveBeenCalled();
    expect(await mongoose.models.User.countDocuments()).toBe(1);
  });

  it('refuses an email outside the allowed domains before looking the account up', async () => {
    const { app, setAuthTokens } = buildApp({ allowedDomains: ['corp.example'] });
    const res = await post(app, sign(key));

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ code: 'access_forbidden' });
    expect(setAuthTokens).not.toHaveBeenCalled();
  });

  it('answers 401 access_missing and issues no session without the header', async () => {
    const { app, setAuthTokens } = buildApp();
    const res = await post(app);

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ code: 'access_missing' });
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(setAuthTokens).not.toHaveBeenCalled();
  });

  it('answers 401 access_invalid for a token that fails verification', async () => {
    const { app, setAuthTokens } = buildApp();
    const res = await post(app, sign(key, claims({ aud: ['someone-else'] })));

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ code: 'access_invalid' });
    expect(setAuthTokens).not.toHaveBeenCalled();
  });

  it('answers 503 access_unavailable when the signing keys cannot be fetched', async () => {
    const fetch = jest.fn(async () => {
      throw new Error('connect ECONNREFUSED 10.0.0.1:443 secret-detail');
    });
    const { app } = buildApp({ fetch });
    const res = await post(app, sign(key));

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ code: 'access_unavailable' });
    expect(loggedText()).not.toContain('secret-detail');
  });

  it.each([
    ['absent', null],
    ['turned off', { ...enabled, enabled: false }],
    ['missing its audience', { enabled: true, teamDomain: TEAM }],
    ['pointed at a plain-http team domain', { ...enabled, teamDomain: 'http://team.example' }],
    ['given a team domain with a path', { ...enabled, teamDomain: `${TEAM}/evil` }],
    ['pointed at a metadata address', { ...enabled, teamDomain: 'https://169.254.169.254' }],
    ['pointed at another domain', { ...enabled, teamDomain: 'https://keys.example.com' }],
    [
      'pointed at a lookalike domain',
      { ...enabled, teamDomain: 'https://team.cloudflareaccess.com.evil.com' },
    ],
    [
      'given a mis-cased team domain',
      { ...enabled, teamDomain: 'https://TEAM.cloudflareaccess.com' },
    ],
  ])('is inert (404) when the configuration is %s', async (_name, accessLogin) => {
    const fetch = jest.fn();
    const { app, setAuthTokens } = buildApp({ accessLogin, fetch });
    const res = await post(app, sign(key));

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: 'access_disabled' });
    expect(fetch).not.toHaveBeenCalled();
    expect(setAuthTokens).not.toHaveBeenCalled();
  });

  it('never puts the token in a response body or a log line', async () => {
    const { app } = buildApp();
    const tokens = [
      sign(key),
      sign(key, claims({ email: 'stranger@example.com' })),
      sign(key, claims({ iss: 'https://other.cloudflareaccess.com' })),
    ];
    for (const token of tokens) {
      const res = await post(app, token);
      expect(res.text).not.toContain(token);
      expect(res.text).not.toContain(token.split('.')[1]);
    }
    const logged = loggedText();
    for (const token of tokens) {
      expect(logged).not.toContain(token.split('.')[1]);
      expect(logged).not.toContain(token.split('.')[2]);
    }
  });
});

describe('resolveAccessLogin', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('resolves environment references and derives the key endpoint from the team origin', () => {
    process.env.TEST_CF_TEAM = `${TEAM}/`;
    process.env.TEST_CF_AUD = AUD;
    expect(
      resolveAccessLogin({
        enabled: true,
        teamDomain: '${TEST_CF_TEAM}',
        audience: '${TEST_CF_AUD}',
      }),
    ).toMatchObject({
      ok: true,
      value: { issuer: TEAM, certsUrl: `${TEAM}/cdn-cgi/access/certs`, audience: AUD },
    });
  });

  it.each([
    'https://169.254.169.254',
    'https://keys.example.com',
    'https://cloudflareaccess.com.evil.com',
    'https://TEAM.cloudflareaccess.com',
  ])('refuses %s as the team domain, with a configuration warning', async (teamDomain) => {
    expect(resolveAccessLogin({ enabled: true, teamDomain, audience: AUD })).toEqual({
      ok: false,
      error: { code: 'bad_team_domain' },
    });
    const { app } = buildApp({ accessLogin: { enabled: true, teamDomain, audience: AUD } });
    await post(app, sign(key));
    expect(logger.warn).toHaveBeenCalledWith(
      '[AccessLogin] Not usable: bad_team_domain (check accessLogin in librechat.yaml)',
    );
  });

  it('reports an unfilled audience reference instead of trusting it literally', () => {
    expect(
      resolveAccessLogin({ enabled: true, teamDomain: TEAM, audience: '${TEST_CF_MISSING}' }),
    ).toEqual({ ok: false, error: { code: 'bad_audience' } });
  });
});
