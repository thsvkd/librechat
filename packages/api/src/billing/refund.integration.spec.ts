import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods } from '@librechat/data-schemas';

let mongoServer: MongoMemoryServer;
let billing: ReturnType<typeof createMethods>;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  billing = createMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

const userId = new mongoose.Types.ObjectId();

async function makeOrder(overrides?: Record<string, unknown>) {
  const order = await billing.createBillingOrder({
    userId,
    orderId: `lc_${Math.random().toString(36).slice(2)}`,
    kind: 'topup',
    amountKrw: 5_000,
    credits: 900_000,
    ...overrides,
  });
  if (!order) {
    throw new Error('order insert failed');
  }
  return order;
}

describe('billing recovery fences against real Mongoose', () => {
  it('claims the recovery exactly once across concurrent cancels', async () => {
    const order = await makeOrder();
    await billing.markBillingOrderConfirmed(order.orderId, 'pk_1');
    /* The real grant fence keys on the merchant `orderId`, same as the recovery fence. */
    await billing.markBillingOrderCredited(order.orderId, new mongoose.Types.ObjectId().toString());

    const claims = await Promise.all([
      billing.claimBillingOrderRecovery(order.orderId, new mongoose.Types.ObjectId().toString()),
      billing.claimBillingOrderRecovery(order.orderId, new mongoose.Types.ObjectId().toString()),
      billing.claimBillingOrderRecovery(order.orderId, new mongoose.Types.ObjectId().toString()),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);

    const after = await billing.findBillingOrderByOrderId(order.orderId);
    expect(after?.recoveredTxId).toBeTruthy();
  });

  it('refuses the recovery claim on an order that was never credited', async () => {
    const order = await makeOrder();
    await billing.markBillingOrderConfirmed(order.orderId, 'pk_2');
    expect(
      await billing.claimBillingOrderRecovery(
        order.orderId,
        new mongoose.Types.ObjectId().toString(),
      ),
    ).toBe(false);
  });

  it('accumulates canceled amounts capped at the price and flips fully-canceled rows', async () => {
    const order = await makeOrder();
    await billing.markBillingOrderConfirmed(order.orderId, 'pk_3');
    await billing.markBillingOrderCredited(order.orderId, new mongoose.Types.ObjectId().toString());

    const partial = await billing.addBillingOrderCanceledAmount(order.orderId, 2_000);
    expect(partial?.canceledAmountKrw).toBe(2_000);
    expect(partial?.status).toBe('credited');

    const more = await billing.addBillingOrderCanceledAmount(order.orderId, 2_000);
    expect(more?.canceledAmountKrw).toBe(4_000);
    expect(more?.status).toBe('credited');

    /* Over-cancelling clamps at the price and marks the order canceled. */
    const full = await billing.addBillingOrderCanceledAmount(order.orderId, 3_000);
    expect(full?.canceledAmountKrw).toBe(5_000);
    expect(full?.status).toBe('canceled');

    const junk = await billing.addBillingOrderCanceledAmount(order.orderId, -10);
    expect(junk?.canceledAmountKrw).toBe(5_000);
  });

  it('leaves a never-credited order out of the recovery path but still tracks cancels', async () => {
    const order = await makeOrder();
    await billing.markBillingOrderConfirmed(order.orderId, 'pk_4');
    const canceled = await billing.addBillingOrderCanceledAmount(order.orderId, 5_000);
    /* confirmed (not credited) + full cancel: the lifecycle flip guard covers pending/confirmed. */
    expect(canceled?.canceledAmountKrw).toBe(5_000);
    expect(
      await billing.claimBillingOrderRecovery(
        order.orderId,
        new mongoose.Types.ObjectId().toString(),
      ),
    ).toBe(false);
  });

  it('returns null for unknown orders', async () => {
    expect(await billing.addBillingOrderCanceledAmount('lc_missing', 1_000)).toBeNull();
    expect(
      await billing.claimBillingOrderRecovery(
        'lc_missing',
        new mongoose.Types.ObjectId().toString(),
      ),
    ).toBe(false);
  });
});
