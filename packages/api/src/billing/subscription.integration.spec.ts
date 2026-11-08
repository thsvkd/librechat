import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { logger, createModels, createMethods } from '@librechat/data-schemas';
import type { TossClient } from './toss';
import {
  createCustomerKey,
  createOrderId,
  isSubscriptionOrderId,
  subscriptionOrderId,
} from './ids';
import { createSubscriptionService, toSubscriptionView } from './subscription';
import { createPlanResolver } from './confirm';

const DAY = 24 * 60 * 60 * 1000;
const plan = {
  planId: 'premium_monthly',
  kind: 'subscription' as const,
  amountKrw: 9900,
  credits: 2_000_000,
  periodDays: 31,
};

let mongoServer: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  await Promise.all(
    ['BillingSubscription', 'BillingOrder', 'Balance', 'Transaction'].map((name) =>
      mongoose.models[name].deleteMany({}),
    ),
  );
});

type ChargeMode = 'ok' | 'reject' | 'network' | 'unavailable' | 'unauthorized' | 'malformed';

/** Stands in for Toss: replays a settled answer per orderId the way the Idempotency-Key does,
 *  and yields between steps so concurrent runners genuinely interleave. */
function fakeToss() {
  let mode: ChargeMode = 'ok';
  const settled = new Map<string, Awaited<ReturnType<TossClient['chargeBillingKey']>>>();
  const charges: string[] = [];
  const toss: Pick<TossClient, 'issueBillingKey' | 'chargeBillingKey'> = {
    issueBillingKey: jest.fn(async ({ authKey }: { authKey: string }) =>
      authKey === 'refused'
        ? { ok: false as const, code: 'rejected' as const, status: 400 }
        : { ok: true as const, billingKey: `bk_secret_${authKey}` },
    ),
    chargeBillingKey: jest.fn(async ({ orderId }: { orderId: string }) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (mode === 'network') {
        return { ok: false as const, code: 'network' as const };
      }
      if (mode === 'unavailable') {
        return { ok: false as const, code: 'unavailable' as const, status: 503 };
      }
      if (mode === 'unauthorized') {
        return { ok: false as const, code: 'unauthorized' as const, status: 401 };
      }
      if (mode === 'malformed') {
        return { ok: false as const, code: 'malformed_response' as const };
      }
      const replay = settled.get(orderId);
      if (replay) {
        return replay;
      }
      charges.push(orderId);
      const answer =
        mode === 'ok'
          ? { ok: true as const, status: 'DONE', paymentKey: `pk_${orderId}` }
          : { ok: false as const, code: 'rejected' as const, status: 400 };
      settled.set(orderId, answer);
      return answer;
    }),
  };
  return { toss, charges, setMode: (next: ChargeMode) => (mode = next) };
}

type Deps = Parameters<typeof createSubscriptionService>[0];

function setup(overrides: Partial<Deps> = {}) {
  const clock = { now: new Date('2026-11-08T00:00:00Z') };
  const fake = fakeToss();
  const service = createSubscriptionService({
    toss: fake.toss,
    resolvePlan: createPlanResolver([plan], true),
    policy: { retryLimit: 3, graceDays: 7 },
    now: () => clock.now,
    findSubscription: methods.findBillingSubscriptionByUser,
    startSubscription: methods.startBillingSubscription,
    claimDueSubscription: methods.claimDueBillingSubscription,
    settleSubscription: methods.settleBillingSubscription,
    cancelSubscription: methods.cancelBillingSubscription,
    createOrder: methods.createBillingOrder,
    findOrderByOrderId: methods.findBillingOrderByOrderId,
    markConfirmed: methods.markBillingOrderConfirmed,
    markFailed: methods.markBillingOrderFailed,
    markCredited: methods.markBillingOrderCredited,
    getBalanceCredits: async (user) => (await methods.findBalanceByUser(user))?.tokenCredits ?? 0,
    setBalanceCredits: (user, credits) =>
      methods.updateBalance({ user, incrementValue: 0, setValues: { tokenCredits: credits } }),
    recordLedger: methods.recordSubscriptionLedger,
    ...overrides,
  });
  const advance = (ms: number) => {
    clock.now = new Date(clock.now.getTime() + ms);
  };
  return { service, clock, advance, ...fake };
}

async function newSubscriber(service: ReturnType<typeof setup>['service']) {
  const userId = new mongoose.Types.ObjectId().toString();
  await methods.updateBalance({ user: userId, incrementValue: 20_000 });
  const outcome = await service.subscribe({
    userId,
    planId: plan.planId,
    authKey: 'auth_ok',
    customerKey: createCustomerKey(userId),
  });
  return { userId, outcome };
}

const balanceOf = async (userId: string) => (await methods.findBalanceByUser(userId))?.tokenCredits;
const subscriptionOf = (userId: string) =>
  mongoose.models.BillingSubscription.findOne({ userId }).select('+billingKey').lean<{
    status: string;
    billingKey?: string;
    failCount: number;
    periodEnd: Date;
    nextChargeAt: Date;
    graceUntil: Date | null;
  }>();

describe('subscription first charge', () => {
  it('issues the key, charges once, resets credits and activates the period', async () => {
    const { service, clock, charges } = setup();
    const { userId, outcome } = await newSubscriber(service);

    expect(outcome).toEqual({
      ok: true,
      subscription: {
        planId: plan.planId,
        status: 'active',
        pending: false,
        periodStart: clock.now,
        periodEnd: new Date(clock.now.getTime() + 31 * DAY),
        graceUntil: null,
      },
    });
    expect(charges).toHaveLength(1);
    expect(await balanceOf(userId)).toBe(2_000_000);

    const orders = await methods.findBillingOrdersByUser(userId);
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({ kind: 'subscription', status: 'credited', amountKrw: 9900 });

    const ledger = await methods.getTransactions({ user: userId, context: 'subscriptionCharge' });
    expect(ledger.map((tx) => tx.rawAmount)).toEqual([1_980_000]);
  });

  it('never exposes the billing key through the view or the plain read', async () => {
    const { service } = setup();
    const { userId, outcome } = await newSubscriber(service);

    expect(JSON.stringify(outcome)).not.toContain('bk_secret');
    expect(JSON.stringify(await methods.findBillingSubscriptionByUser(userId))).not.toContain(
      'bk_secret',
    );
    expect((await subscriptionOf(userId))?.billingKey).toBe('bk_secret_auth_ok');
  });

  it('refuses a foreign customerKey, a second subscription and a refused auth', async () => {
    const { service, toss } = setup();
    const { userId } = await newSubscriber(service);
    const otherUser = new mongoose.Types.ObjectId().toString();

    await expect(
      service.subscribe({
        userId: otherUser,
        planId: plan.planId,
        authKey: 'a',
        customerKey: createCustomerKey(userId),
      }),
    ).resolves.toEqual({ ok: false, code: 'customer_key_mismatch' });
    await expect(
      service.subscribe({
        userId,
        planId: plan.planId,
        authKey: 'a',
        customerKey: createCustomerKey(userId),
      }),
    ).resolves.toEqual({ ok: false, code: 'already_subscribed' });
    await expect(
      service.subscribe({
        userId: otherUser,
        planId: plan.planId,
        authKey: 'refused',
        customerKey: createCustomerKey(otherUser),
      }),
    ).resolves.toEqual({ ok: false, code: 'billing_auth_rejected' });
    await expect(
      service.subscribe({
        userId: otherUser,
        planId: 'topup_5k',
        authKey: 'a',
        customerKey: createCustomerKey(otherUser),
      }),
    ).resolves.toEqual({ ok: false, code: 'unknown_plan' });
    expect(toss.issueBillingKey).toHaveBeenCalledTimes(2);
  });

  it('leaves no live subscription or key behind when the first charge is refused', async () => {
    const { service, setMode } = setup();
    setMode('reject');
    const { userId, outcome } = await newSubscriber(service);

    expect(outcome).toEqual({ ok: false, code: 'charge_rejected' });
    const row = await subscriptionOf(userId);
    expect(row?.status).toBe('canceled');
    expect(row?.billingKey).toBeUndefined();
    expect(await balanceOf(userId)).toBe(20_000);
  });
});

describe('subscription renewal', () => {
  it('charges and resets exactly once under concurrent runners', async () => {
    const { service, advance, charges } = setup();
    const { userId } = await newSubscriber(service);
    const before = await subscriptionOf(userId);
    await methods.updateBalance({ user: userId, incrementValue: -1_500_000 });
    advance(31 * DAY + 1000);

    const runs = await Promise.all(Array.from({ length: 6 }, () => service.renewDue()));

    expect(runs.reduce((sum, run) => sum + run.charged, 0)).toBe(1);
    expect(charges).toHaveLength(2);
    expect(await balanceOf(userId)).toBe(2_000_000);
    const after = await subscriptionOf(userId);
    expect(after?.periodEnd).toEqual(new Date(before!.periodEnd.getTime() + 31 * DAY));
    const ledger = await methods.getTransactions({ user: userId, context: 'subscriptionCharge' });
    expect(ledger).toHaveLength(2);

    await expect(service.renewDue()).resolves.toEqual({ attempted: 0, charged: 0 });
  });

  it('retries a transport failure with the same order instead of charging twice', async () => {
    const { service, advance, charges, setMode, toss } = setup();
    const { userId } = await newSubscriber(service);
    advance(31 * DAY);
    setMode('network');

    await service.renewDue();
    const pending = await subscriptionOf(userId);
    expect(pending?.failCount).toBe(0);
    expect(pending?.status).toBe('active');

    setMode('ok');
    advance(8 * 60 * 60 * 1000);
    await service.renewDue();

    const orderIds = (toss.chargeBillingKey as jest.Mock).mock.calls.map(([args]) => args.orderId);
    expect(orderIds[1]).toBe(orderIds[2]);
    expect(charges).toHaveLength(2);
    expect((await subscriptionOf(userId))?.status).toBe('active');
  });

  it('retries 3 times in a day, turns past_due, then cancels after the grace days', async () => {
    const { service, advance, setMode, toss, clock } = setup();
    const { userId } = await newSubscriber(service);
    advance(31 * DAY);
    setMode('reject');

    for (const expected of [1, 2]) {
      await service.renewDue();
      const row = await subscriptionOf(userId);
      expect(row).toMatchObject({ status: 'active', failCount: expected });
      advance(8 * 60 * 60 * 1000);
    }
    await service.renewDue();
    const pastDue = await subscriptionOf(userId);
    expect(pastDue?.status).toBe('past_due');
    const graceUntil = pastDue!.graceUntil!;

    for (let day = 0; day < 6; day++) {
      advance(DAY);
      await service.renewDue();
      expect((await subscriptionOf(userId))?.status).toBe('past_due');
    }
    clock.now = new Date(graceUntil);
    await service.renewDue();

    const canceled = await subscriptionOf(userId);
    expect(canceled?.status).toBe('canceled');
    expect(canceled?.billingKey).toBeUndefined();
    const orderIds = (toss.chargeBillingKey as jest.Mock).mock.calls.map(([args]) => args.orderId);
    expect(new Set(orderIds).size).toBe(orderIds.length);
    const orders = await methods.findBillingOrdersByUser(userId);
    expect(orders.filter((order) => order.status === 'failed')).toHaveLength(9);
  });

  it('recovers a past_due subscription with a fresh period on a successful retry', async () => {
    const { service, advance, setMode, clock } = setup();
    const { userId } = await newSubscriber(service);
    advance(31 * DAY);
    setMode('reject');
    for (let attempt = 0; attempt < 3; attempt++) {
      await service.renewDue();
      advance(8 * 60 * 60 * 1000);
    }
    expect((await subscriptionOf(userId))?.status).toBe('past_due');

    setMode('ok');
    advance(DAY);
    await service.renewDue();

    const row = await subscriptionOf(userId);
    expect(row).toMatchObject({ status: 'active', failCount: 0, graceUntil: null });
    expect(row?.periodEnd).toEqual(new Date(clock.now.getTime() + 31 * DAY));
  });
});

describe('subscription cancel', () => {
  it('cancels, drops the key, stops renewals and reports a repeat as not_subscribed', async () => {
    const { service, advance, charges } = setup();
    const { userId } = await newSubscriber(service);

    const canceled = await service.cancel(userId);
    expect(canceled).toMatchObject({ ok: true, subscription: { status: 'canceled' } });
    expect((await subscriptionOf(userId))?.billingKey).toBeUndefined();

    advance(40 * DAY);
    await expect(service.renewDue()).resolves.toEqual({ attempted: 0, charged: 0 });
    expect(charges).toHaveLength(1);
    await expect(service.cancel(userId)).resolves.toEqual({ ok: false, code: 'not_subscribed' });
  });
});

describe('subscriptionOrderId', () => {
  it('fits the Toss orderId rules and changes per attempt', () => {
    const base = {
      _id: new mongoose.Types.ObjectId().toString(),
      userId: 'u',
      customerKey: 'c',
      planId: 'p',
      status: 'active' as const,
      periodEnd: new Date('2026-12-09T00:00:00Z'),
      nextChargeAt: new Date(),
      failCount: 0,
    };
    const first = subscriptionOrderId(base);
    expect(first).toMatch(/^[A-Za-z0-9_=-]{6,64}$/);
    expect(subscriptionOrderId({ ...base, failCount: 1 })).not.toBe(first);
    expect(isSubscriptionOrderId(first)).toBe(true);
    expect(isSubscriptionOrderId(createOrderId(base._id))).toBe(false);
  });
});

const HOUR = 60 * 60 * 1000;

/** Throws once on the first call, then behaves like `fn`: a transient failure mid-flow. */
function failOnce<A extends unknown[], R>(fn: (...args: A) => Promise<R>) {
  let failed = false;
  return async (...args: A): Promise<R> => {
    if (!failed) {
      failed = true;
      throw new Error('transient');
    }
    return fn(...args);
  };
}

const subscribeAs = (
  service: ReturnType<typeof setup>['service'],
  userId: string,
  authKey = 'auth_ok',
) =>
  service.subscribe({
    userId,
    planId: plan.planId,
    authKey,
    customerKey: createCustomerKey(userId),
  });

const ledgerOf = (userId: string) =>
  methods.getTransactions({ user: userId, context: 'subscriptionCharge' });

describe('subscription money-path regressions', () => {
  it('R1: skips missed periods instead of charging them back to back', async () => {
    const { service, advance, clock, charges } = setup();
    const { userId } = await newSubscriber(service);
    await methods.updateBalance({ user: userId, incrementValue: -1_500_000 });
    advance(3 * 31 * DAY + 1000);

    await expect(service.renewDue()).resolves.toEqual({ attempted: 1, charged: 1 });
    await expect(service.renewDue()).resolves.toEqual({ attempted: 0, charged: 0 });

    expect(charges).toHaveLength(2);
    expect(await balanceOf(userId)).toBe(plan.credits);
    expect((await subscriptionOf(userId))?.periodEnd).toEqual(
      new Date(clock.now.getTime() + 31 * DAY),
    );
  });

  it.each(['recordLedger', 'setBalanceCredits', 'markCredited'] as const)(
    'R2: completes a grant interrupted at %s exactly once on replay',
    async (step) => {
      const steps: Partial<Deps> = {
        recordLedger: failOnce(methods.recordSubscriptionLedger),
        setBalanceCredits: failOnce((user: string, credits: number) =>
          methods.updateBalance({ user, incrementValue: 0, setValues: { tokenCredits: credits } }),
        ),
        markCredited: failOnce(methods.markBillingOrderCredited),
      };
      const { service, advance, charges } = setup({ [step]: steps[step] });
      const userId = new mongoose.Types.ObjectId().toString();
      await methods.updateBalance({ user: userId, incrementValue: 20_000 });

      await expect(subscribeAs(service, userId)).rejects.toThrow('transient');
      advance(11 * 60 * 1000);
      await expect(service.renewDue()).resolves.toEqual({ attempted: 1, charged: 1 });

      expect(charges).toHaveLength(1);
      expect(await balanceOf(userId)).toBe(2_000_000);
      expect((await ledgerOf(userId)).map((tx) => tx.rawAmount)).toEqual([1_980_000]);
      const orders = await methods.findBillingOrdersByUser(userId);
      expect(orders.map((order) => order.status)).toEqual(['credited']);
      expect((await methods.findBillingSubscriptionByUser(userId))?.periodStart).not.toBeNull();
    },
  );

  it.each(['network', 'unavailable', 'malformed', 'unauthorized'] as const)(
    'R3: a %s renewal keeps the attempt, the key and failCount, and retries the same order',
    async (mode) => {
      const { service, advance, setMode, charges, toss } = setup();
      const { userId } = await newSubscriber(service);
      advance(31 * DAY);
      setMode(mode);

      await service.renewDue();
      const held = await subscriptionOf(userId);
      expect(held).toMatchObject({
        status: 'active',
        failCount: 0,
        billingKey: 'bk_secret_auth_ok',
      });

      setMode('ok');
      advance(8 * HOUR);
      await expect(service.renewDue()).resolves.toEqual({ attempted: 1, charged: 1 });
      const orderIds = (toss.chargeBillingKey as jest.Mock).mock.calls.map(([a]) => a.orderId);
      expect(orderIds[2]).toBe(orderIds[1]);
      expect(charges).toHaveLength(2);
    },
  );

  it.each(['network', 'unavailable', 'malformed', 'unauthorized'] as const)(
    'R3/R5: a %s first charge stays pending, blocks a second subscribe, and retries in minutes',
    async (mode) => {
      const { service, advance, setMode, charges, clock } = setup();
      const userId = new mongoose.Types.ObjectId().toString();
      setMode(mode);

      await expect(subscribeAs(service, userId)).resolves.toEqual({
        ok: false,
        code: 'toss_unavailable',
      });
      const pending = await subscriptionOf(userId);
      expect(pending).toMatchObject({ status: 'active', billingKey: 'bk_secret_auth_ok' });
      expect(pending?.nextChargeAt).toEqual(new Date(clock.now.getTime() + 5 * 60 * 1000));
      const view = await methods.findBillingSubscriptionByUser(userId);
      expect(toSubscriptionView(view!).pending).toBe(true);
      await expect(subscribeAs(service, userId, 'auth_other')).resolves.toEqual({
        ok: false,
        code: 'subscription_pending',
      });

      setMode('ok');
      advance(5 * 60 * 1000);
      await expect(service.renewDue()).resolves.toEqual({ attempted: 1, charged: 1 });
      expect(charges).toHaveLength(1);
      expect(await balanceOf(userId)).toBe(2_000_000);
      const active = await methods.findBillingSubscriptionByUser(userId);
      expect(toSubscriptionView(active!)).toMatchObject({ pending: false, periodStart: clock.now });
    },
  );

  it('R4: refuses to cancel while a renewal holds the lease, then cancels after it', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    const { service, advance } = setup({
      toss: {
        issueBillingKey: async () => ({ ok: true, billingKey: 'bk_gate' }),
        chargeBillingKey: async ({ orderId }) => {
          calls++;
          if (calls === 2) {
            await gate;
          }
          return { ok: true, status: 'DONE', paymentKey: `pk_${orderId}` };
        },
      },
    });
    const userId = new mongoose.Types.ObjectId().toString();
    await subscribeAs(service, userId);
    advance(31 * DAY);

    const run = service.renewDue();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect(service.cancel(userId)).resolves.toEqual({
      ok: false,
      code: 'renewal_in_progress',
    });
    await expect(subscribeAs(service, userId, 'auth_again')).resolves.toMatchObject({ ok: false });
    release();
    await expect(run).resolves.toEqual({ attempted: 1, charged: 1 });

    expect((await subscriptionOf(userId))?.status).toBe('active');
    await expect(service.cancel(userId)).resolves.toMatchObject({
      ok: true,
      subscription: { status: 'canceled' },
    });
  });

  it('BATCH: one failing row does not starve the rest and is retried after its lease', async () => {
    let armedFor: string | null = null;
    const { service, advance, charges } = setup({
      createOrder: async (data) => {
        if (data.userId === armedFor) {
          throw new Error('order store down for this row');
        }
        return methods.createBillingOrder(data);
      },
    });
    const { userId: failing } = await newSubscriber(service);
    const { userId: healthy } = await newSubscriber(service);
    advance(31 * DAY);
    armedFor = failing;

    await expect(service.renewDue()).resolves.toEqual({ attempted: 2, charged: 1 });
    expect(charges).toHaveLength(3);

    armedFor = null;
    advance(11 * 60 * 1000);
    await expect(service.renewDue()).resolves.toEqual({ attempted: 1, charged: 1 });
    expect(charges).toHaveLength(4);
    expect((await subscriptionOf(healthy))?.status).toBe('active');
  });

  it('REPLAY: refuses an authKey this account already consumed', async () => {
    const { service, toss } = setup();
    const userId = new mongoose.Types.ObjectId().toString();
    await subscribeAs(service, userId);
    await service.cancel(userId);

    await expect(subscribeAs(service, userId)).resolves.toEqual({
      ok: false,
      code: 'auth_key_reused',
    });
    expect(toss.issueBillingKey).toHaveBeenCalledTimes(1);
    await expect(subscribeAs(service, userId, 'auth_fresh')).resolves.toMatchObject({ ok: true });
    const stored = await mongoose.models.BillingSubscription.findOne({ userId }).lean<{
      authKeyHash?: string;
    }>();
    expect(JSON.stringify(stored)).not.toContain('auth_fresh');
  });

  it('PLAN: a plan missing from the config skips the tick and keeps the subscriber', async () => {
    const { service, advance, clock, charges } = setup();
    const { userId } = await newSubscriber(service);
    advance(31 * DAY);
    const { service: misconfigured } = setup({ resolvePlan: () => null, now: () => clock.now });

    await expect(misconfigured.renewDue()).resolves.toEqual({ attempted: 1, charged: 0 });
    expect(await subscriptionOf(userId)).toMatchObject({
      status: 'active',
      billingKey: 'bk_secret_auth_ok',
    });

    advance(8 * HOUR);
    await expect(service.renewDue()).resolves.toEqual({ attempted: 1, charged: 1 });
    expect(charges).toHaveLength(2);
  });

  it('CONFIRM: an order that cannot be confirmed is neither granted nor advanced', async () => {
    const { service, advance } = setup({
      markConfirmed: async (orderId, paymentKey) => {
        await mongoose.models.BillingOrder.updateOne({ orderId }, { status: 'canceled' });
        return methods.markBillingOrderConfirmed(orderId, paymentKey);
      },
    });
    const userId = new mongoose.Types.ObjectId().toString();
    await expect(subscribeAs(service, userId)).rejects.toThrow('could not be confirmed');
    advance(11 * 60 * 1000);

    await service.renewDue();
    expect(await balanceOf(userId)).toBeUndefined();
    expect(await ledgerOf(userId)).toHaveLength(0);
    expect((await subscriptionOf(userId))?.status).toBe('canceled');
  });

  it('R1: a renewal 30.9 days late starts a fresh period instead of a near-burst second charge', async () => {
    const { service, advance, clock, charges } = setup();
    const { userId } = await newSubscriber(service);
    advance(31 * DAY + 30.9 * DAY);

    await expect(service.renewDue()).resolves.toEqual({ attempted: 1, charged: 1 });
    expect((await subscriptionOf(userId))?.periodEnd).toEqual(
      new Date(clock.now.getTime() + 31 * DAY),
    );
    advance(0.1 * DAY + 1000);
    await expect(service.renewDue()).resolves.toEqual({ attempted: 0, charged: 0 });
    expect(charges).toHaveLength(2);
  });

  it('R1: a renewal a few hours late keeps the schedule', async () => {
    const { service, advance } = setup();
    const { userId } = await newSubscriber(service);
    const before = await subscriptionOf(userId);
    advance(31 * DAY + 6 * HOUR);

    await expect(service.renewDue()).resolves.toEqual({ attempted: 1, charged: 1 });
    expect((await subscriptionOf(userId))?.periodEnd).toEqual(
      new Date(before!.periodEnd.getTime() + 31 * DAY),
    );
  });

  it('R5: a pending first charge cannot be canceled, keeps its key, and settles later', async () => {
    const { service, advance, setMode, charges } = setup();
    const userId = new mongoose.Types.ObjectId().toString();
    setMode('network');
    await subscribeAs(service, userId);
    advance(60 * 1000);

    await expect(service.cancel(userId)).resolves.toEqual({
      ok: false,
      code: 'subscription_pending',
    });
    expect(await subscriptionOf(userId)).toMatchObject({
      status: 'active',
      billingKey: 'bk_secret_auth_ok',
    });

    setMode('ok');
    advance(10 * 60 * 1000);
    await expect(service.renewDue()).resolves.toEqual({ attempted: 1, charged: 1 });
    expect(charges).toHaveLength(1);
    expect((await methods.findBillingOrdersByUser(userId)).map((o) => o.status)).toEqual([
      'credited',
    ]);
  });

  it('R5: an unanswered first charge backs off, then parks after a day with one alert', async () => {
    const alert = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    const { service, advance, setMode, toss } = setup();
    const userId = new mongoose.Types.ObjectId().toString();
    setMode('malformed');
    await subscribeAs(service, userId);

    for (let tick = 0; tick < 3 * 24 * 12; tick++) {
      advance(5 * 60 * 1000 + 1);
      await service.renewDue();
    }

    const calls = (toss.chargeBillingKey as jest.Mock).mock.calls.length;
    expect(calls).toBeLessThanOrEqual(12);
    const parked = await subscriptionOf(userId);
    expect(parked).toMatchObject({
      status: 'active',
      nextChargeAt: null,
      billingKey: 'bk_secret_auth_ok',
    });
    expect((await methods.findBillingOrdersByUser(userId)).map((o) => o.status)).toEqual([
      'pending',
    ]);
    const alerts = alert.mock.calls.filter(([message]) => String(message).includes('unresolved'));
    expect(alerts).toHaveLength(1);
    expect(JSON.stringify(alerts)).not.toContain('bk_secret');
    await expect(subscribeAs(service, userId, 'auth_other')).resolves.toEqual({
      ok: false,
      code: 'subscription_pending',
    });
    await expect(service.cancel(userId)).resolves.toEqual({
      ok: false,
      code: 'subscription_pending',
    });
    alert.mockRestore();
  });

  it('REPLAY: a stalled second post of the same authKey is refused after a cancel', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { service, advance, charges, toss } = setup();
    const issue = toss.issueBillingKey;
    let issues = 0;
    toss.issueBillingKey = async (args) => {
      if (++issues === 1) {
        await gate;
      }
      return issue(args);
    };
    const userId = new mongoose.Types.ObjectId().toString();

    const stalled = subscribeAs(service, userId, 'same');
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(subscribeAs(service, userId, 'same')).resolves.toMatchObject({ ok: true });
    advance(60 * 1000);
    await expect(service.cancel(userId)).resolves.toMatchObject({ ok: true });
    release();

    await expect(stalled).resolves.toEqual({ ok: false, code: 'auth_key_reused' });
    expect(charges).toHaveLength(1);
    expect((await subscriptionOf(userId))?.status).toBe('canceled');
  });

  it('REPLAY: an older authKey is refused after later subscriptions', async () => {
    const { service, advance, toss } = setup();
    const userId = new mongoose.Types.ObjectId().toString();
    for (const key of ['k1', 'k2']) {
      await expect(subscribeAs(service, userId, key)).resolves.toMatchObject({ ok: true });
      advance(60 * 1000);
      await expect(service.cancel(userId)).resolves.toMatchObject({ ok: true });
    }

    await expect(subscribeAs(service, userId, 'k1')).resolves.toEqual({
      ok: false,
      code: 'auth_key_reused',
    });
    expect(toss.issueBillingKey).toHaveBeenCalledTimes(2);
  });
});
