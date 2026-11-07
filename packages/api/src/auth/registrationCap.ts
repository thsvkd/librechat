import { isEnabled } from '~/utils/common';

/**
 * Startup flag for the sign-up entry: false once a capped deployment reached its account count.
 * `registration.maxRegistrations` unset means uncapped, so existing deployments keep seeing true.
 */
export function isRegistrationOpen({
  maxRegistrations,
  userCount,
}: {
  maxRegistrations: number | undefined | null;
  userCount: number;
}): boolean {
  if (maxRegistrations == null) {
    return true;
  }
  return userCount < maxRegistrations;
}

/**
 * Rejects registration once the deployment reached its account cap, even for a valid invite.
 * `registration.maxRegistrations` unset keeps today's uncapped behavior; `ALLOW_REGISTRATION=false`
 * still gates everything before this check runs. The stable `registration_full` code lets the UI
 * show localized copy instead of a raw message.
 */
export interface RegistrationCapDependencies {
  countUsers: () => Promise<number>;
  getAppConfig: (
    options?: unknown,
  ) => Promise<{ registration?: { maxRegistrations?: number } } | undefined | null>;
}

/** `ALLOW_REGISTRATION` mirrors the middleware that runs just before this one, so a social or
 *  invite path that skips `validateRegistration` cannot slip past the cap. */
function registrationOpen(): boolean {
  return isEnabled(process.env.ALLOW_REGISTRATION);
}

export function createCheckRegistrationCap(deps: RegistrationCapDependencies) {
  return async function checkRegistrationCap(
    req: unknown,
    res: { status: (code: number) => { json: (body: unknown) => unknown } },
    next: () => void,
  ): Promise<void> {
    try {
      if (!registrationOpen()) {
        next();
        return;
      }

      const appConfig = await deps.getAppConfig({ baseOnly: true });
      const maxRegistrations = appConfig?.registration?.maxRegistrations;
      if (maxRegistrations == null) {
        next();
        return;
      }

      const userCount = await deps.countUsers();
      if (userCount >= maxRegistrations) {
        res.status(403).json({
          code: 'registration_full',
          message: 'Registration is full.',
        });
        return;
      }

      next();
    } catch {
      /** Fail closed: a count failure must not open registration on a capped deployment. */
      res.status(500).json({
        code: 'registration_check_failed',
        message: 'Unable to verify registration availability.',
      });
    }
  };
}
