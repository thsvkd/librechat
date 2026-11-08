import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createBillingSubscriptionModel } from '~/models/billing';
import { createTransactionModel } from '~/models/transaction';
import { createBillingMethods } from './billing';

let mongoServer: MongoMemoryServer;
let methods: ReturnType<typeof createBillingMethods>;

const userId = new mongoose.Types.ObjectId().toString();
const now = new Date('2026-11-08T00:00:00Z');
const lease = new Date(now.getTime() + 60_000);
const afterLease = new Date(lease.getTime() + 1);

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  createBillingSubscriptionModel(mongoose);
  createTransactionModel(mongoose);
  methods = createBillingMethods(mongoose);
  await mongoose.connect(mongoServer.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  await mongoose.models.BillingSubscription.deleteMany({});
});

function start(overrides: Partial<Parameters<typeof methods.startBillingSubscription>[0]> = {}) {
  return methods.startBillingSubscription({
    userId,
    customerKey: `lc-user=${userId}`,
    planId: 'premium',
    billingKey: 'bk_opaque',
    authKeyHash: 'hash_1',
    now,
    leaseUntil: lease,
    ...overrides,
  });
}

/** A started row whose first charge settled (periodStart set), leased again by a runner. */
async function paidAndLeased() {
  const started = await start();
  await methods.settleBillingSubscription(
    started!._id,
    { periodEnd: started!.periodEnd, failCount: 0 },
    { periodStart: now, nextChargeAt: now },
  );
  await methods.claimDueBillingSubscription(now, lease);
  return started;
}

describe('billing subscription methods', () => {
  it('returns the billing key only on the charge-path reads', async () => {
    const started = await start();
    expect(started?.billingKey).toBe('bk_opaque');

    const read = await methods.findBillingSubscriptionByUser(userId);
    expect(read).not.toBeNull();
    expect(read).not.toHaveProperty('billingKey');
  });

  it('refuses a second start while the first holds the lease or is active', async () => {
    expect(await start()).not.toBeNull();
    expect(await start({ billingKey: 'bk_other' })).toBeNull();
  });

  it('leases a due subscription to exactly one of many concurrent claimers', async () => {
    const started = await start();
    await methods.settleBillingSubscription(
      started!._id,
      { periodEnd: started!.periodEnd, failCount: 0 },
      { nextChargeAt: now },
    );

    const claims = await Promise.all(
      Array.from({ length: 8 }, () => methods.claimDueBillingSubscription(now, lease)),
    );
    const winners = claims.filter((claim) => claim != null);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.billingKey).toBe('bk_opaque');
  });

  it('applies a settle only on the attempt it fences', async () => {
    const started = await start();
    const fence = { periodEnd: started!.periodEnd, failCount: 0 };
    expect(await methods.settleBillingSubscription(started!._id, fence, { failCount: 1 })).toBe(
      true,
    );
    expect(await methods.settleBillingSubscription(started!._id, fence, { failCount: 2 })).toBe(
      false,
    );
  });

  it('cancels only once the lease is free, drops the key, and blocks later settles', async () => {
    const started = await paidAndLeased();
    expect(await methods.cancelBillingSubscription(userId, now)).toBeNull();
    const canceled = await methods.cancelBillingSubscription(userId, afterLease);
    expect(canceled?.status).toBe('canceled');
    expect(await methods.cancelBillingSubscription(userId, afterLease)).toBeNull();

    const raw = await mongoose.models.BillingSubscription.findById(started!._id)
      .select('+billingKey')
      .lean<{ billingKey?: string }>();
    expect(raw?.billingKey).toBeUndefined();
    expect(
      await methods.settleBillingSubscription(
        started!._id,
        { periodEnd: started!.periodEnd, failCount: 0 },
        { status: 'active' },
      ),
    ).toBe(false);
  });

  it('lets a canceled subscriber start again with a new key', async () => {
    await paidAndLeased();
    await methods.cancelBillingSubscription(userId, afterLease);
    const restarted = await start({ billingKey: 'bk_new', authKeyHash: 'hash_2', now: afterLease });
    expect(restarted?.status).toBe('active');
    expect(restarted?.billingKey).toBe('bk_new');
  });

  it('refuses to cancel a pending first charge and keeps its key', async () => {
    const started = await start();
    await methods.settleBillingSubscription(
      started!._id,
      { periodEnd: started!.periodEnd, failCount: 0 },
      { nextChargeAt: afterLease },
    );

    expect(await methods.cancelBillingSubscription(userId, afterLease)).toBeNull();
    const raw = await mongoose.models.BillingSubscription.findById(started!._id)
      .select('+billingKey')
      .lean<{ status: string; billingKey?: string }>();
    expect(raw).toMatchObject({ status: 'active', billingKey: 'bk_opaque' });
  });

  it('refuses a consumed authKey fingerprint in the start write, keeping the last 10', async () => {
    const cycle = async (hash: string, at: Date) => {
      const started = await start({ authKeyHash: hash, now: at, leaseUntil: at });
      if (started) {
        await methods.settleBillingSubscription(
          started._id,
          { periodEnd: started.periodEnd, failCount: 0 },
          { periodStart: at },
        );
        await methods.cancelBillingSubscription(userId, at);
      }
      return started;
    };
    for (let i = 1; i <= 11; i++) {
      expect(await cycle(`hash_${i}`, new Date(now.getTime() + i))).not.toBeNull();
    }
    const later = new Date(now.getTime() + 100);
    expect(await cycle('hash_11', later)).toBeNull();
    expect(await cycle('hash_2', later)).toBeNull();
    const row = await mongoose.models.BillingSubscription.findOne({ userId }).lean<{
      authKeyHashes: string[];
    }>();
    expect(row?.authKeyHashes).toEqual(Array.from({ length: 10 }, (_, i) => `hash_${i + 2}`));
    expect(await cycle('hash_1', later)).not.toBeNull();
  });

  it('writes a subscription ledger row once per fixed id', async () => {
    const entry = {
      transactionId: new mongoose.Types.ObjectId().toString(),
      user: userId,
      rawAmount: 1_980_000,
      orderId: 'lc_s0_x',
    };
    expect(await methods.recordSubscriptionLedger(entry)).toBe(true);
    expect(await methods.recordSubscriptionLedger(entry)).toBe(false);
    const rows = await mongoose.models.Transaction.find({ messageId: 'lc_s0_x' }).lean<
      Array<{ tokenValue: number; context: string }>
    >();
    expect(rows).toEqual([
      expect.objectContaining({ tokenValue: 1_980_000, context: 'subscriptionCharge' }),
    ]);
  });
});
