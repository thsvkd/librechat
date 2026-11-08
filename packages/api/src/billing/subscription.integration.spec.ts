import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods } from '@librechat/data-schemas';
import type { TossClient } from './toss';
import {
  createCustomerKey,
  createOrderId,
  isSubscriptionOrderId,
  subscriptionOrderId,
} from './ids';
import { createSubscriptionService } from './subscription';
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

type ChargeMode = 'ok' | 'reject' | 'network';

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

function setup() {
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
    updateBalance: methods.updateBalance,
    recordTransaction: async ({ user, rawAmount, orderId }) => {
      await methods.createTransaction({
        user,
        tokenType: 'credits',
        context: 'subscriptionCharge',
        rawAmount,
        messageId: orderId,
        balance: { enabled: false },
      } as Parameters<typeof methods.createTransaction>[0]);
    },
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
