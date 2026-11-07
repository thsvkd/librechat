import { createCheckRegistrationCap, isRegistrationOpen } from './registrationCap';

type Res = {
  statusCode?: number;
  body?: Record<string, unknown>;
  status: (code: number) => { json: (body: Record<string, unknown>) => void };
};

const makeRes = (): Res => ({
  status(code: number) {
    this.statusCode = code;
    return {
      json: (body: Record<string, unknown>) => {
        this.body = body;
      },
    };
  },
});

describe('createCheckRegistrationCap', () => {
  const original = process.env.ALLOW_REGISTRATION;
  afterEach(() => {
    if (original === undefined) {
      delete process.env.ALLOW_REGISTRATION;
    } else {
      process.env.ALLOW_REGISTRATION = original;
    }
  });

  it('passes through when no cap is configured', async () => {
    process.env.ALLOW_REGISTRATION = 'true';
    const countUsers = jest.fn().mockResolvedValue(9);
    const check = createCheckRegistrationCap({
      countUsers,
      getAppConfig: async () => ({ registration: {} }),
    });
    const next = jest.fn();
    await check({}, makeRes() as never, next);
    expect(next).toHaveBeenCalled();
    expect(countUsers).not.toHaveBeenCalled();
  });

  it('allows registration below the cap', async () => {
    process.env.ALLOW_REGISTRATION = 'true';
    const check = createCheckRegistrationCap({
      countUsers: async () => 9,
      getAppConfig: async () => ({ registration: { maxRegistrations: 10 } }),
    });
    const next = jest.fn();
    const res = makeRes();
    await check({}, res as never, next);
    expect(next).toHaveBeenCalled();
    expect(res.statusCode).toBeUndefined();
  });

  it('refuses at the cap with the stable code, even for a valid invite', async () => {
    process.env.ALLOW_REGISTRATION = 'true';
    const check = createCheckRegistrationCap({
      countUsers: async () => 10,
      getAppConfig: async () => ({ registration: { maxRegistrations: 10 } }),
    });
    const next = jest.fn();
    const res = makeRes();
    await check({ invite: { email: 'a@b.c' } } as never, res as never, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(res.body?.code).toBe('registration_full');
  });

  it('is inert when registration is disabled — validateRegistration rejects', async () => {
    process.env.ALLOW_REGISTRATION = 'false';
    const countUsers = jest.fn();
    const check = createCheckRegistrationCap({
      countUsers,
      getAppConfig: async () => {
        throw new Error('must not read config');
      },
    });
    const next = jest.fn();
    await check({}, makeRes() as never, next);
    expect(next).toHaveBeenCalled();
    expect(countUsers).not.toHaveBeenCalled();
  });

  it('fails closed when the count throws', async () => {
    process.env.ALLOW_REGISTRATION = 'true';
    const check = createCheckRegistrationCap({
      countUsers: async () => {
        throw new Error('db down');
      },
      getAppConfig: async () => ({ registration: { maxRegistrations: 10 } }),
    });
    const next = jest.fn();
    const res = makeRes();
    await check({}, res as never, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(500);
    expect(res.body?.code).toBe('registration_check_failed');
  });
});

describe('isRegistrationOpen', () => {
  it('stays open when no cap is configured', () => {
    expect(isRegistrationOpen({ maxRegistrations: undefined, userCount: 10_000 })).toBe(true);
  });

  it('closes at the cap', () => {
    expect(isRegistrationOpen({ maxRegistrations: 10, userCount: 9 })).toBe(true);
    expect(isRegistrationOpen({ maxRegistrations: 10, userCount: 10 })).toBe(false);
    expect(isRegistrationOpen({ maxRegistrations: 10, userCount: 11 })).toBe(false);
  });
});
