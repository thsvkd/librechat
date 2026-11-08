import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createBillingOrderModel } from '~/models/billing';
import { createBillingMethods } from './billing';

let mongoServer: MongoMemoryServer;
let methods: ReturnType<typeof createBillingMethods>;

const userId = new mongoose.Types.ObjectId().toString();
const otherUser = new mongoose.Types.ObjectId().toString();
const now = Date.now();
const minutesAgo = (minutes: number) => new Date(now - minutes * 60_000);

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  createBillingOrderModel(mongoose);
  methods = createBillingMethods(mongoose);
  await mongoose.connect(mongoServer.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  await mongoose.models.BillingOrder.deleteMany({});
});

async function order(
  orderId: string,
  createdAt: Date,
  overrides: { userId?: string; kind?: 'topup' | 'subscription'; status?: string } = {},
) {
  await methods.createBillingOrder({
    userId: overrides.userId ?? userId,
    orderId,
    kind: overrides.kind ?? 'topup',
    amountKrw: 5_000,
    credits: 900_000,
  });
  /* Straight to the collection: timestamps would otherwise stamp createdAt with now. */
  await mongoose.models.BillingOrder.collection.updateOne(
    { orderId },
    { $set: { createdAt, ...(overrides.status ? { status: overrides.status } : {}) } },
  );
}

describe('findUnsettledTopupOrders', () => {
  it("lists only the caller's unsettled top-ups inside the window, newest first, capped", async () => {
    await order('lc_old_pending', minutesAgo(30));
    await order('lc_new_pending', minutesAgo(1));
    await order('lc_confirmed', minutesAgo(10), { status: 'confirmed' });
    await order('lc_credited', minutesAgo(2), { status: 'credited' });
    await order('lc_failed', minutesAgo(3), { status: 'failed' });
    await order('lc_expired_window', minutesAgo(61));
    await order('lc_subscription', minutesAgo(4), { kind: 'subscription' });
    await order('lc_other_user', minutesAgo(5), { userId: otherUser });

    const rows = await methods.findUnsettledTopupOrders(userId, minutesAgo(60), 5);

    expect(rows.map((row) => row.orderId)).toEqual([
      'lc_new_pending',
      'lc_confirmed',
      'lc_old_pending',
    ]);
    expect(rows[0]).toMatchObject({ userId, amountKrw: 5_000, credits: 900_000, kind: 'topup' });
    expect(typeof rows[0]._id).toBe('string');
  });

  it('caps the result at the given limit', async () => {
    for (let i = 0; i < 4; i++) {
      await order(`lc_${i}`, minutesAgo(i + 1));
    }
    const rows = await methods.findUnsettledTopupOrders(userId, minutesAgo(60), 2);
    expect(rows.map((row) => row.orderId)).toEqual(['lc_0', 'lc_1']);
  });
});
