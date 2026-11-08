import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods } from '@librechat/data-schemas';
import type { RefundableOrder } from './refund';
import type { OrderView } from './confirm';
import type { TossClient } from './toss';
import { createConfirmPayment } from './confirm';
import { createRefundCredits } from './refund';
import { createGrantCredits } from './credits';
import { createOrderId } from './ids';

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
    ['BillingOrder', 'Balance', 'Transaction'].map((name) => mongoose.models[name].deleteMany({})),
  );
});

const CREDITS = 900_000;
const AMOUNT = 5_000;

/** Toss stands in for the network only: confirm answers DONE, cancel covers the full price. */
function fakeToss() {
  return {
    confirmPayment: jest.fn(async ({ paymentKey }: { paymentKey: string }) => ({
      ok: true as const,
      status: 'DONE',
      paymentKey,
    })),
    getPayment: jest.fn(),
    cancelPayment: jest.fn(async () => ({
      ok: true as const,
      status: 'CANCELED',
      canceledAmount: AMOUNT,
    })),
  } as unknown as TossClient;
}

/** The same binding api/server/services/billingConfirmService.js does, against the real
 *  data-schemas methods, so the fence is exercised with Mongoose casting and the real filter. */
function wire(toss: TossClient) {
  const grantCredits = createGrantCredits({
    markCredited: (orderId, transactionId) =>
      methods.markBillingOrderCredited(orderId, transactionId),
    updateBalance: ({ user, incrementValue }) => methods.updateBalance({ user, incrementValue }),
    recordTransaction: async ({ user, credits, orderId }) => {
      await methods.createTransaction({
        user,
        tokenType: 'credits',
        context: 'paymentTopup',
        rawAmount: credits,
        messageId: orderId,
        balance: { enabled: false },
      } as Parameters<typeof methods.createTransaction>[0]);
    },
  });
  const findOrder = (orderId: string) =>
    methods.findBillingOrderByOrderId(orderId) as unknown as Promise<OrderView | null>;
  const confirmPayment = createConfirmPayment({
    toss,
    findOrderByOrderId: findOrder,
    markConfirmed: (orderId, paymentKey) =>
      methods.markBillingOrderConfirmed(
        orderId,
        paymentKey,
      ) as unknown as Promise<OrderView | null>,
    markFailed: (orderId, failureCode) => methods.markBillingOrderFailed(orderId, failureCode),
    grantCredits,
  });
  const refundCredits = createRefundCredits({
    toss,
    findOrderByOrderId: (orderId) =>
      methods.findBillingOrderByOrderId(orderId) as unknown as Promise<RefundableOrder | null>,
    addCanceledAmount: (orderId, amount) =>
      methods.addBillingOrderCanceledAmount(
        orderId,
        amount,
      ) as unknown as Promise<RefundableOrder | null>,
    claimRecovery: (orderId, recoveredTxId) =>
      methods.claimBillingOrderRecovery(orderId, recoveredTxId),
    updateBalance: ({ user, incrementValue }) => methods.updateBalance({ user, incrementValue }),
    recordRefundAudit: async ({ user, credits, orderId }) => {
      await methods.createTransaction({
        user,
        tokenType: 'credits',
        context: 'paymentRefund',
        rawAmount: -credits,
        messageId: orderId,
        balance: { enabled: false },
      } as Parameters<typeof methods.createTransaction>[0]);
    },
  });
  return { confirmPayment, refundCredits };
}

async function pendingOrder() {
  const userId = new mongoose.Types.ObjectId().toString();
  const orderId = createOrderId(userId);
  await methods.createBillingOrder({
    userId,
    orderId,
    kind: 'topup',
    planId: 'topup_5k',
    amountKrw: AMOUNT,
    credits: CREDITS,
  });
  return { userId, orderId, paymentKey: `pk_${orderId}` };
}

const balanceOf = async (userId: string) =>
  (await methods.findBalanceByUser(userId))?.tokenCredits ?? 0;

const ledgerRows = (orderId: string, context: string) =>
  mongoose.models.Transaction.find({ messageId: orderId, context }).lean();

describe('top-up confirm → grant against the real data-schemas methods', () => {
  it('credits a first confirm exactly once: balance, ledger row, credited row with its fence', async () => {
    const order = await pendingOrder();
    const { confirmPayment } = wire(fakeToss());

    await expect(confirmPayment(order)).resolves.toEqual({ ok: true, status: 'credited' });

    expect(await balanceOf(order.userId)).toBe(CREDITS);
    const rows = await ledgerRows(order.orderId, 'paymentTopup');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tokenType: 'credits',
      rawAmount: CREDITS,
      tokenValue: CREDITS,
    });
    const stored = await methods.findBillingOrderByOrderId(order.orderId);
    expect(stored?.status).toBe('credited');
    expect(stored?.creditedTxId?.toString()).toMatch(/^[0-9a-f]{24}$/);
  });

  it('credits once when two confirms race', async () => {
    const order = await pendingOrder();
    const { confirmPayment } = wire(fakeToss());

    const outcomes = await Promise.all([confirmPayment(order), confirmPayment(order)]);

    expect(outcomes.map((o) => (o.ok ? o.status : o.code)).sort()).toEqual([
      'already_credited',
      'credited',
    ]);
    expect(await balanceOf(order.userId)).toBe(CREDITS);
    expect(await ledgerRows(order.orderId, 'paymentTopup')).toHaveLength(1);
  });

  it('answers a replayed confirm with already_credited and leaves the balance alone', async () => {
    const order = await pendingOrder();
    const toss = fakeToss();
    const { confirmPayment } = wire(toss);
    await confirmPayment(order);

    await expect(confirmPayment(order)).resolves.toEqual({ ok: true, status: 'already_credited' });
    expect(await balanceOf(order.userId)).toBe(CREDITS);
    expect(await ledgerRows(order.orderId, 'paymentTopup')).toHaveLength(1);
    expect(toss.confirmPayment).toHaveBeenCalledTimes(1);
  });

  it('credits a confirmed-but-never-credited order on a later confirm', async () => {
    /* The state a failed grant leaves behind: Toss confirmed, the row moved to confirmed, no
       creditedTxId and no balance write. */
    const order = await pendingOrder();
    await methods.markBillingOrderConfirmed(order.orderId, order.paymentKey);
    const { confirmPayment } = wire(fakeToss());

    await expect(confirmPayment(order)).resolves.toEqual({ ok: true, status: 'credited' });
    expect(await balanceOf(order.userId)).toBe(CREDITS);
    expect((await methods.findBillingOrderByOrderId(order.orderId))?.status).toBe('credited');
  });
});

describe('top-up cancel → recovery against the real data-schemas methods', () => {
  it('claws back a granted top-up once across repeated cancels', async () => {
    const order = await pendingOrder();
    const { confirmPayment, refundCredits } = wire(fakeToss());
    await confirmPayment(order);

    const cancel = () => refundCredits({ orderId: order.orderId, cancelReason: 'test_cancel' });
    await expect(cancel()).resolves.toEqual({
      ok: true,
      status: 'recovered',
      recovered: CREDITS,
    });
    await expect(cancel()).resolves.toEqual({ ok: true, status: 'no_credits_to_recover' });

    expect(await balanceOf(order.userId)).toBe(0);
    expect(await ledgerRows(order.orderId, 'paymentRefund')).toHaveLength(1);
    const stored = await methods.findBillingOrderByOrderId(order.orderId);
    expect(stored?.status).toBe('canceled');
    expect(stored?.recoveredTxId?.toString()).toMatch(/^[0-9a-f]{24}$/);
  });
});
