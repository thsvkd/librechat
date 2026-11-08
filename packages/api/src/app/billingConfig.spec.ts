import type { AppConfig } from '@librechat/data-schemas';
import { warnIfSubscriptionsBlocked } from '~/billing/subscription';
import { getBillingStartupConfig } from './config';

const plans = [
  { planId: 'topup_5k', kind: 'topup' as const, amountKrw: 5000, credits: 900000 },
  { planId: 'premium_monthly', kind: 'subscription' as const, amountKrw: 9900, credits: 2000000 },
];

const configured = {
  config: {},
  fileStrategy: 'local' as const,
  imageOutputType: 'base64' as const,
  billing: { enabled: true, plans },
} as unknown as AppConfig;

describe('getBillingStartupConfig', () => {
  const original = { ...process.env };
  afterEach(() => {
    process.env = { ...original };
  });

  it('publishes the client key and plans only when both env keys exist', () => {
    process.env.TOSS_CLIENT_KEY = 'ck_test_public';
    process.env.TOSS_SECRET_KEY = 'sk_test_secret';

    const result = getBillingStartupConfig(configured);
    expect(result).toEqual({ clientKey: 'ck_test_public', plans });
    /* The secret key never appears in the startup payload. */
    expect(JSON.stringify(result)).not.toContain('sk_test_secret');
  });

  it('publishes the return origin only when billing.returnOrigin is set', () => {
    process.env.TOSS_CLIENT_KEY = 'ck_test_public';
    process.env.TOSS_SECRET_KEY = 'sk_test_secret';

    expect(getBillingStartupConfig(configured)?.returnOrigin).toBeUndefined();
    expect(
      getBillingStartupConfig({
        ...configured,
        billing: { ...configured.billing, returnOrigin: 'https://pay.example.com' },
      } as unknown as AppConfig)?.returnOrigin,
    ).toBe('https://pay.example.com');
  });

  it('stays absent without either env key', () => {
    process.env.TOSS_CLIENT_KEY = 'ck_test_public';
    delete process.env.TOSS_SECRET_KEY;
    expect(getBillingStartupConfig(configured)).toBeUndefined();

    delete process.env.TOSS_CLIENT_KEY;
    process.env.TOSS_SECRET_KEY = 'sk_test_secret';
    expect(getBillingStartupConfig(configured)).toBeUndefined();
  });

  it('stays absent when the yaml catalog is disabled or empty', () => {
    process.env.TOSS_CLIENT_KEY = 'ck_test_public';
    process.env.TOSS_SECRET_KEY = 'sk_test_secret';

    expect(
      getBillingStartupConfig({
        config: {},
        billing: { enabled: false, plans },
      } as unknown as AppConfig),
    ).toBeUndefined();
    expect(
      getBillingStartupConfig({
        config: {},
        billing: { enabled: true, plans: [] },
      } as unknown as AppConfig),
    ).toBeUndefined();
    expect(getBillingStartupConfig(undefined)).toBeUndefined();
  });

  it('drops incomplete plan entries instead of publishing partial prices', () => {
    process.env.TOSS_CLIENT_KEY = 'ck_test_public';
    process.env.TOSS_SECRET_KEY = 'sk_test_secret';

    const partial = {
      config: {},
      billing: { enabled: true, plans: [{ planId: 'broken' }, ...plans] as never },
    } as unknown as AppConfig;
    expect(getBillingStartupConfig(partial)?.plans).toEqual(plans);
  });

  it('advertises recurring subscriptions only when the toggle is on and autoRefill is off', () => {
    process.env.TOSS_CLIENT_KEY = 'ck_test_public';
    process.env.TOSS_SECRET_KEY = 'sk_test_secret';
    const subscriptionPlans = [plans[0], { ...plans[1], periodDays: 31 }];
    const withToggle = (autoRefillEnabled: boolean) =>
      ({
        config: {},
        balance: { autoRefillEnabled },
        billing: { enabled: true, plans: subscriptionPlans, subscription: { enabled: true } },
      }) as unknown as AppConfig;

    expect(getBillingStartupConfig(withToggle(false))).toEqual({
      clientKey: 'ck_test_public',
      plans: subscriptionPlans,
      subscriptions: true,
    });
    expect(getBillingStartupConfig(withToggle(true))?.subscriptions).toBeUndefined();
    expect(getBillingStartupConfig(configured)?.subscriptions).toBeUndefined();
  });

  it('warns at startup when autoRefill keeps an enabled subscription toggle off', () => {
    const warn = jest.fn();
    const config = (autoRefillEnabled: boolean) =>
      ({
        balance: { autoRefillEnabled },
        billing: { enabled: true, plans, subscription: { enabled: true } },
      }) as unknown as AppConfig;

    warnIfSubscriptionsBlocked(config(false), { warn });
    expect(warn).not.toHaveBeenCalled();
    warnIfSubscriptionsBlocked(config(true), { warn });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('balance.autoRefillEnabled'));
  });
});
