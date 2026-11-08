import { logger } from '@librechat/data-schemas';
import { accessLoginConfigSchema, extractEnvVariable } from 'librechat-data-provider';
import type { AppConfig, IUser } from '@librechat/data-schemas';
import type { NextFunction, Request, Response } from 'express';
import type { GetAppConfigOptions } from '~/app/service';
import type { AccessKeyFetch } from './jwks';
import { resolveAppConfigForUser, resolvePreAuthAppConfig } from '~/app/resolve';
import { AccessKeysUnavailableError, createAccessKeyStore } from './jwks';
import { sanitizeUserForAuthResponse } from '~/auth/localRefresh';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isEmailDomainAllowed } from '~/auth/domain';
import { verifyAccessJwt } from './verify';

/** The header Cloudflare Access puts the signed assertion in (Node lowercases header names). */
export const ACCESS_JWT_HEADER: string = 'cf-access-jwt-assertion';

/** Stable codes the sign-in endpoint answers with; never the token or an exception's text. */
export type AccessLoginErrorCode =
  | 'access_disabled'
  | 'access_missing'
  | 'access_invalid'
  | 'access_forbidden'
  | 'access_unavailable'
  | 'access_error';

export interface ResolvedAccessLogin {
  /** Team origin; the exact `iss` an assertion must carry. */
  issuer: string;
  certsUrl: string;
  audience: string;
  clockToleranceSeconds: number;
  jwksTimeoutMs: number;
  jwksCacheTtlMs: number;
}

export type AccessLoginResolution =
  | { ok: true; value: ResolvedAccessLogin }
  | { ok: false; error: { code: 'disabled' | 'bad_team_domain' | 'bad_audience' } };

/** What a `${NAME}` reference still looks like when the environment had nothing to fill it. */
const UNRESOLVED = /\$\{[^}]*\}/;

/**
 * The `accessLogin` settings with `${ENV_VAR}` references resolved, or why sign-in from the
 * Access assertion is off. The team domain must be a bare `https://` origin, since it is both the
 * required issuer and the host the signing keys are fetched from.
 */
export function resolveAccessLogin(raw: unknown): AccessLoginResolution {
  const loaded = accessLoginConfigSchema.safeParse(raw ?? {});
  if (
    !loaded.success ||
    loaded.data.enabled !== true ||
    !loaded.data.teamDomain ||
    !loaded.data.audience
  ) {
    return { ok: false, error: { code: 'disabled' } };
  }

  const teamDomain = extractEnvVariable(loaded.data.teamDomain).trim().replace(/\/+$/, '');
  const url = URL.canParse(teamDomain) ? new URL(teamDomain) : null;
  /** The exact origin (so a mis-cased or decorated value fails closed) of a Cloudflare Access
   *  team, never an arbitrary host the signing keys would be fetched from. */
  if (
    url == null ||
    url.protocol !== 'https:' ||
    url.origin !== teamDomain ||
    !url.hostname.endsWith('.cloudflareaccess.com')
  ) {
    return { ok: false, error: { code: 'bad_team_domain' } };
  }

  const audience = extractEnvVariable(loaded.data.audience).trim();
  if (!audience || UNRESOLVED.test(audience)) {
    return { ok: false, error: { code: 'bad_audience' } };
  }

  return {
    ok: true,
    value: {
      issuer: url.origin,
      certsUrl: `${url.origin}/cdn-cgi/access/certs`,
      audience,
      clockToleranceSeconds: loaded.data.clockToleranceSeconds,
      jwksTimeoutMs: loaded.data.jwksTimeoutMs,
      jwksCacheTtlMs: loaded.data.jwksCacheTtlMs,
    },
  };
}

type AccessLoginUser = IUser & { id?: string };

interface AccessLoginLocals {
  accessLogin?: ResolvedAccessLogin;
  accessLoginAppConfig?: AppConfig;
}

export interface AccessLoginDependencies {
  getAppConfig: (options: GetAppConfigOptions) => Promise<AppConfig>;
  findUser: (criteria: { email: string }, fieldsToSelect?: string) => Promise<IUser | null>;
  setAuthTokens: (
    userId: IUser['_id'],
    res: Response,
    session: null,
    req: Request,
  ) => Promise<string>;
  /** SSRF-safe fetch the team's signing keys are loaded through. */
  fetch: AccessKeyFetch;
  now?: () => number;
}

export interface AccessLoginHandlers {
  requireEnabled: (req: Request, res: Response, next: NextFunction) => Promise<void>;
  authenticate: (req: Request, res: Response, next: NextFunction) => Promise<void>;
  issueSession: (req: Request, res: Response) => Promise<void>;
}

/** Fields the session response and later middleware never need. */
const USER_PROJECTION = '-password -__v -totpSecret -backupCodes -federatedTokens';

const refuse = (res: Response, status: number, code: AccessLoginErrorCode): void => {
  res.status(status).json({ code });
};

/**
 * Sign-in from the Cloudflare Access assertion, as three steps the route places around the
 * shared auth middleware (`requireEnabled` before the limiter and ban check, `authenticate`
 * before the per-user ban check and balance setup, `issueSession` last), the way the OpenID
 * callback places `oauthHandler`:
 * - `requireEnabled` answers 404 unless librechat.yaml turns the feature on.
 * - `authenticate` verifies the assertion and finds the existing account its email names. It
 *   never creates an account and takes nothing but the email from the token.
 * - `issueSession` issues the same LibreChat session an OpenID sign-in issues.
 */
export function createAccessLogin(deps: AccessLoginDependencies): AccessLoginHandlers {
  const getKey = createAccessKeyStore({ fetch: deps.fetch, now: deps.now });

  const requireEnabled = async (
    _req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const appConfig = await resolvePreAuthAppConfig(deps.getAppConfig);
      const resolution = resolveAccessLogin(appConfig?.accessLogin);
      if (!resolution.ok) {
        if (resolution.error.code !== 'disabled') {
          logger.warn(
            `[AccessLogin] Not usable: ${resolution.error.code} (check accessLogin in librechat.yaml)`,
          );
        }
        return refuse(res, 404, 'access_disabled');
      }
      const locals = res.locals as AccessLoginLocals;
      locals.accessLogin = resolution.value;
      locals.accessLoginAppConfig = appConfig;
      return next();
    } catch (error) {
      logger.error('[AccessLogin] Could not read the configuration', getSafeErrorMetadata(error));
      return refuse(res, 500, 'access_error');
    }
  };

  const authenticate = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const { accessLogin: settings, accessLoginAppConfig: baseConfig } =
      res.locals as AccessLoginLocals;
    if (!settings) {
      return refuse(res, 404, 'access_disabled');
    }
    const header = req.headers[ACCESS_JWT_HEADER];
    const token = typeof header === 'string' ? header.trim() : '';
    if (!token) {
      return refuse(res, 401, 'access_missing');
    }

    try {
      const verified = await verifyAccessJwt(token, {
        issuer: settings.issuer,
        audience: settings.audience,
        clockToleranceSeconds: settings.clockToleranceSeconds,
        now: deps.now,
        getKey: (kid) =>
          getKey({
            certsUrl: settings.certsUrl,
            kid,
            timeoutMs: settings.jwksTimeoutMs,
            ttlMs: settings.jwksCacheTtlMs,
          }),
      });
      if (!verified.ok) {
        logger.warn(`[AccessLogin] Refused an Access assertion [reason: ${verified.error.code}]`);
        return refuse(res, 401, 'access_invalid');
      }

      const { email } = verified.value;
      if (!isEmailDomainAllowed(email, baseConfig?.registration?.allowedDomains)) {
        logger.warn('[AccessLogin] Refused an Access sign-in: email domain not allowed');
        return refuse(res, 403, 'access_forbidden');
      }

      const user = (await deps.findUser({ email }, USER_PROJECTION)) as AccessLoginUser | null;
      if (!user) {
        logger.warn('[AccessLogin] Refused an Access sign-in: no account has that email');
        return refuse(res, 403, 'access_forbidden');
      }
      /** As `findOpenIDUser`: an email alone never opens an account another provider owns, and an
       *  account that set up two-factor keeps it rather than being signed in past it. */
      if (user.provider !== 'openid' || user.twoFactorEnabled === true) {
        logger.warn(
          `[AccessLogin] Refused an Access sign-in: account is not an OpenID account without two-factor [userId: ${user._id}]`,
        );
        return refuse(res, 403, 'access_forbidden');
      }

      const userConfig = await resolveAppConfigForUser(deps.getAppConfig, user);
      if (!isEmailDomainAllowed(email, userConfig?.registration?.allowedDomains)) {
        logger.warn(
          `[AccessLogin] Refused an Access sign-in: email domain not allowed [userId: ${user._id}]`,
        );
        return refuse(res, 403, 'access_forbidden');
      }

      user.id = user._id.toString();
      req.user = user;
      return next();
    } catch (error) {
      if (error instanceof AccessKeysUnavailableError) {
        logger.error(
          '[AccessLogin] Access signing keys are unavailable',
          getSafeErrorMetadata(error),
        );
        return refuse(res, 503, 'access_unavailable');
      }
      logger.error('[AccessLogin] Sign-in failed', getSafeErrorMetadata(error));
      return refuse(res, 500, 'access_error');
    }
  };

  const issueSession = async (req: Request, res: Response): Promise<void> => {
    const user = req.user as AccessLoginUser | undefined;
    if (!user) {
      return refuse(res, 401, 'access_missing');
    }
    try {
      const token = await deps.setAuthTokens(user._id, res, null, req);
      logger.info(`[AccessLogin] login success for user: ${user._id}`);
      res.status(200).send({ token, user: sanitizeUserForAuthResponse(user) });
    } catch (error) {
      logger.error('[AccessLogin] Could not issue a session', getSafeErrorMetadata(error));
      return refuse(res, 500, 'access_error');
    }
  };

  return { requireEnabled, authenticate, issueSession };
}
