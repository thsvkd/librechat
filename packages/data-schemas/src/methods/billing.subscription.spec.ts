import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createBillingSubscriptionModel } from '~/models/billing';
import { createBillingMethods } from './billing';

let mongoServer: MongoMemoryServer;
let methods: ReturnType<typeof createBillingMethods>;

const userId = new mongoose.Types.ObjectId().toString();
const now = new Date('2026-11-08T00:00:00Z');
const lease = new Date(now.getTime() + 60_000);

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  createBillingSubscriptionModel(mongoose);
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
    now,
    leaseUntil: lease,
    ...overrides,
  });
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

  it('cancels once, drops the key, and blocks later settles', async () => {
    const started = await start();
    const canceled = await methods.cancelBillingSubscription(userId);
    expect(canceled?.status).toBe('canceled');
    expect(await methods.cancelBillingSubscription(userId)).toBeNull();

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
    await start();
    await methods.cancelBillingSubscription(userId);
    const restarted = await start({ billingKey: 'bk_new' });
    expect(restarted?.status).toBe('active');
    expect(restarted?.billingKey).toBe('bk_new');
  });
});
