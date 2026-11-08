import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods } from '@librechat/data-schemas';
import type { TossClient, TossOrderLookupResult } from './toss';
import type { ReconcileOrder } from './reconcile';
import type { RefundableOrder } from './refund';
import type { OrderView } from './confirm';
import { createReconcilePendingOrders } from './reconcile';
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
function wire(toss: TossClient, opts: { failBalanceOnce?: boolean } = {}) {
  let failBalance = opts.failBalanceOnce === true;
  const grantCredits = createGrantCredits({
    markCredited: (orderId, transactionId) =>
      methods.markBillingOrderCredited(orderId, transactionId),
    releaseCredit: (orderId, transactionId) =>
      methods.releaseBillingOrderCredit(orderId, transactionId),
    updateBalance: async ({ user, incrementValue }) => {
      if (failBalance) {
        failBalance = false;
        throw new Error('transient balance failure');
      }
      return methods.updateBalance({ user, incrementValue });
    },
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
  const confirmDeps = {
    toss,
    findOrderByOrderId: findOrder,
    markConfirmed: (orderId: string, paymentKey: string) =>
      methods.markBillingOrderConfirmed(
        orderId,
        paymentKey,
      ) as unknown as Promise<OrderView | null>,
    markFailed: (orderId: string, failureCode: string) =>
      methods.markBillingOrderFailed(orderId, failureCode),
    grantCredits,
  };
  const confirmPayment = createConfirmPayment(confirmDeps);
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
  return { confirmPayment, refundCredits, confirmDeps };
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

describe('grant fence release against the real data-schemas methods', () => {
  it('reverts to confirmed when the balance write fails, so the next confirm credits once', async () => {
    const order = await pendingOrder();
    const toss = fakeToss();
    const failing = wire(toss, { failBalanceOnce: true });

    await expect(failing.confirmPayment(order)).rejects.toThrow('transient balance failure');
    const stuck = await methods.findBillingOrderByOrderId(order.orderId);
    expect(stuck?.status).toBe('confirmed');
    expect(stuck?.creditedTxId ?? null).toBeNull();
    expect(await balanceOf(order.userId)).toBe(0);

    await expect(failing.confirmPayment(order)).resolves.toEqual({ ok: true, status: 'credited' });
    await expect(failing.confirmPayment(order)).resolves.toEqual({
      ok: true,
      status: 'already_credited',
    });
    expect(await balanceOf(order.userId)).toBe(CREDITS);
    expect(await ledgerRows(order.orderId, 'paymentTopup')).toHaveLength(1);
  });

  it("cannot undo a grant another caller's token completed", async () => {
    const order = await pendingOrder();
    await wire(fakeToss()).confirmPayment(order);
    const stored = await methods.findBillingOrderByOrderId(order.orderId);

    const otherToken = new mongoose.Types.ObjectId().toString();
    await expect(methods.releaseBillingOrderCredit(order.orderId, otherToken)).resolves.toBe(false);
    const after = await methods.findBillingOrderByOrderId(order.orderId);
    expect(after?.status).toBe('credited');
    expect(after?.creditedTxId?.toString()).toBe(stored?.creditedTxId?.toString());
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

type TossState = 'IN_PROGRESS' | 'DONE' | 'EXPIRED' | 'unavailable' | 'network';

/** A stateful Toss: payments keyed by orderId, confirm moves IN_PROGRESS to DONE and replays
 *  DONE (the Idempotency-Key behaviour), and every call yields so concurrent passes interleave. */
function statefulToss(repeatConfirm: 'replay' | 'already_processed' = 'replay') {
  const payments = new Map<string, { state: TossState; paymentKey: string; totalAmount: number }>();
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const toss = {
    getPaymentByOrderId: jest.fn(async (orderId: string): Promise<TossOrderLookupResult> => {
      await tick();
      const payment = payments.get(orderId);
      if (!payment) {
        return { ok: false, code: 'not_found', status: 404 };
      }
      if (payment.state === 'unavailable' || payment.state === 'network') {
        return { ok: false, code: payment.state };
      }
      return {
        ok: true,
        status: payment.state,
        paymentKey: payment.paymentKey,
        totalAmount: payment.totalAmount,
      };
    }),
    confirmPayment: jest.fn(async ({ orderId }: { orderId: string; amount: number }) => {
      await tick();
      const payment = payments.get(orderId);
      if (payment?.state === 'network') {
        return { ok: false as const, code: 'network' as const };
      }
      const repeatRefused = payment?.state === 'DONE' && repeatConfirm === 'already_processed';
      if (!payment || repeatRefused || !['IN_PROGRESS', 'DONE'].includes(payment.state)) {
        return { ok: false as const, code: 'rejected' as const, status: 400 };
      }
      payment.state = 'DONE';
      return { ok: true as const, status: 'DONE', paymentKey: payment.paymentKey };
    }),
  } as unknown as TossClient & {
    getPaymentByOrderId: jest.Mock;
    confirmPayment: jest.Mock;
  };
  const set = (orderId: string, state: TossState, totalAmount = AMOUNT) =>
    payments.set(orderId, { state, paymentKey: `pk_${orderId}`, totalAmount });
  return { toss, set };
}

function reconcileWith(toss: TossClient) {
  const { confirmDeps } = wire(toss);
  const reconcile = createReconcilePendingOrders({
    ...confirmDeps,
    findUnsettledTopupOrders: (userId, since, limit) =>
      methods.findUnsettledTopupOrders(userId, since, limit) as unknown as Promise<
        ReconcileOrder[]
      >,
  });
  return (userId: string) => reconcile({ userId, windowMs: 60 * 60_000 });
}

const statusOf = async (orderId: string) =>
  (await methods.findBillingOrderByOrderId(orderId))?.status;

describe('reconcilePendingOrders against the real data-schemas methods', () => {
  it('confirms an IN_PROGRESS payment with the server amount and credits once across two concurrent passes', async () => {
    const order = await pendingOrder();
    const { toss, set } = statefulToss();
    /* Toss's own amount, deliberately different from the order row's price. */
    set(order.orderId, 'IN_PROGRESS', 1);
    const reconcile = reconcileWith(toss);

    const summaries = await Promise.all([reconcile(order.userId), reconcile(order.userId)]);

    expect(summaries.reduce((sum, s) => sum + s.credited, 0)).toBe(1);
    expect(summaries.every((s) => s.checked === 1)).toBe(true);
    expect(await balanceOf(order.userId)).toBe(CREDITS);
    expect(await ledgerRows(order.orderId, 'paymentTopup')).toHaveLength(1);
    expect(await statusOf(order.orderId)).toBe('credited');
    for (const [args] of toss.confirmPayment.mock.calls) {
      expect(args).toEqual({
        orderId: order.orderId,
        paymentKey: order.paymentKey,
        amount: AMOUNT,
      });
    }
  });

  it('credits a DONE payment once and a later pass changes nothing', async () => {
    const order = await pendingOrder();
    const { toss, set } = statefulToss();
    set(order.orderId, 'DONE');
    const reconcile = reconcileWith(toss);

    await expect(reconcile(order.userId)).resolves.toEqual({ checked: 1, credited: 1 });
    await expect(reconcile(order.userId)).resolves.toEqual({ checked: 0, credited: 0 });
    expect(await balanceOf(order.userId)).toBe(CREDITS);
  });

  it('credits a confirmed-but-never-credited order that Toss reports DONE', async () => {
    const order = await pendingOrder();
    await methods.markBillingOrderConfirmed(order.orderId, order.paymentKey);
    const { toss, set } = statefulToss();
    set(order.orderId, 'DONE');

    await expect(reconcileWith(toss)(order.userId)).resolves.toEqual({ checked: 1, credited: 1 });
    expect(await balanceOf(order.userId)).toBe(CREDITS);
  });

  it('fails an expired payment and leaves an order Toss does not know as pending, crediting neither', async () => {
    const expired = await pendingOrder();
    const unknown = await pendingOrder();
    const { toss, set } = statefulToss();
    set(expired.orderId, 'EXPIRED');
    const reconcile = reconcileWith(toss);

    await expect(reconcile(expired.userId)).resolves.toEqual({ checked: 1, credited: 0 });
    await expect(reconcile(unknown.userId)).resolves.toEqual({ checked: 1, credited: 0 });

    expect(await statusOf(expired.orderId)).toBe('failed');
    expect(await statusOf(unknown.orderId)).toBe('pending');
    expect(await balanceOf(expired.userId)).toBe(0);
    expect(await balanceOf(unknown.userId)).toBe(0);
    expect(toss.confirmPayment).not.toHaveBeenCalled();
  });

  it('keeps an order pending on an uncertain answer and settles it on a later pass', async () => {
    const order = await pendingOrder();
    const { toss, set } = statefulToss();
    set(order.orderId, 'unavailable');
    const reconcile = reconcileWith(toss);

    await expect(reconcile(order.userId)).resolves.toEqual({ checked: 1, credited: 0 });
    expect(await statusOf(order.orderId)).toBe('pending');

    set(order.orderId, 'IN_PROGRESS');
    await expect(reconcile(order.userId)).resolves.toEqual({ checked: 1, credited: 1 });
    expect(await balanceOf(order.userId)).toBe(CREDITS);
  });

  it('keeps going past an order whose confirm hit a transport failure', async () => {
    const stuck = await pendingOrder();
    const userId = stuck.userId;
    const paid = createOrderId(userId);
    await methods.createBillingOrder({
      userId,
      orderId: paid,
      kind: 'topup',
      amountKrw: AMOUNT,
      credits: CREDITS,
    });
    const { toss, set } = statefulToss();
    set(stuck.orderId, 'IN_PROGRESS');
    set(paid, 'IN_PROGRESS');
    /* Lookup succeeds, then the confirm call itself never gets an answer. */
    toss.confirmPayment.mockImplementationOnce(async () => ({ ok: false, code: 'network' }));

    await expect(reconcileWith(toss)(userId)).resolves.toEqual({ checked: 2, credited: 1 });
    expect([await statusOf(stuck.orderId), await statusOf(paid)].sort()).toEqual([
      'credited',
      'pending',
    ]);
    expect(await balanceOf(userId)).toBe(CREDITS);
  });

  it("never looks at or settles another user's order", async () => {
    const mine = await pendingOrder();
    const theirs = await pendingOrder();
    const { toss, set } = statefulToss();
    set(theirs.orderId, 'IN_PROGRESS');

    await expect(reconcileWith(toss)(mine.userId)).resolves.toEqual({ checked: 1, credited: 0 });

    expect(toss.getPaymentByOrderId).not.toHaveBeenCalledWith(theirs.orderId);
    expect(await statusOf(theirs.orderId)).toBe('pending');
    expect(await balanceOf(theirs.userId)).toBe(0);
  });

  it('ignores orders older than the window', async () => {
    const order = await pendingOrder();
    await mongoose.models.BillingOrder.collection.updateOne(
      { orderId: order.orderId },
      { $set: { createdAt: new Date(Date.now() - 61 * 60_000) } },
    );
    const { toss, set } = statefulToss();
    set(order.orderId, 'IN_PROGRESS');

    await expect(reconcileWith(toss)(order.userId)).resolves.toEqual({ checked: 0, credited: 0 });
    expect(toss.getPaymentByOrderId).not.toHaveBeenCalled();
    expect(await statusOf(order.orderId)).toBe('pending');
  });

  it('credits a DONE payment whose confirm answer was lost without confirming again', async () => {
    const order = await pendingOrder();
    const { toss, set } = statefulToss('already_processed');
    set(order.orderId, 'DONE');

    await expect(reconcileWith(toss)(order.userId)).resolves.toEqual({ checked: 1, credited: 1 });
    expect(toss.confirmPayment).not.toHaveBeenCalled();
    expect(await statusOf(order.orderId)).toBe('credited');
    expect(await balanceOf(order.userId)).toBe(CREDITS);
  });

  it('credits a confirmed-but-uncredited row that Toss reports DONE once, without a second confirm', async () => {
    const order = await pendingOrder();
    await methods.markBillingOrderConfirmed(order.orderId, order.paymentKey);
    const { toss, set } = statefulToss('already_processed');
    set(order.orderId, 'DONE');
    const reconcile = reconcileWith(toss);

    await expect(reconcile(order.userId)).resolves.toEqual({ checked: 1, credited: 1 });
    await expect(reconcile(order.userId)).resolves.toEqual({ checked: 0, credited: 0 });
    expect(toss.confirmPayment).not.toHaveBeenCalled();
    expect(await balanceOf(order.userId)).toBe(CREDITS);
    expect(await ledgerRows(order.orderId, 'paymentTopup')).toHaveLength(1);
  });

  it('leaves a DONE payment alone when Toss reports a different amount', async () => {
    const order = await pendingOrder();
    const { toss, set } = statefulToss();
    set(order.orderId, 'DONE', AMOUNT - 1);

    await expect(reconcileWith(toss)(order.userId)).resolves.toEqual({ checked: 1, credited: 0 });
    expect(await statusOf(order.orderId)).toBe('pending');
    expect(await balanceOf(order.userId)).toBe(0);
  });

  it('does not fail an order whose confirm was refused while Toss still shows the payment alive', async () => {
    const alive = await pendingOrder();
    const dead = await pendingOrder();
    const { toss, set } = statefulToss();
    set(alive.orderId, 'IN_PROGRESS');
    set(dead.orderId, 'IN_PROGRESS');
    const refuse = async () => ({ ok: false as const, code: 'rejected' as const, status: 400 });
    toss.confirmPayment.mockImplementationOnce(refuse);
    await expect(reconcileWith(toss)(alive.userId)).resolves.toEqual({ checked: 1, credited: 0 });
    expect(await statusOf(alive.orderId)).toBe('pending');

    /* The refusal was real: by the re-check Toss has expired the payment. */
    toss.confirmPayment.mockImplementationOnce(async () => {
      set(dead.orderId, 'EXPIRED');
      return refuse();
    });
    await expect(reconcileWith(toss)(dead.userId)).resolves.toEqual({ checked: 1, credited: 0 });
    expect(await statusOf(dead.orderId)).toBe('failed');
  });

  it('reaches an older paid order behind newer abandoned ones and fails the long-abandoned', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const make = async (minutesAgo: number) => {
      const orderId = createOrderId(userId);
      await methods.createBillingOrder({
        userId,
        orderId,
        kind: 'topup',
        amountKrw: AMOUNT,
        credits: CREDITS,
      });
      await mongoose.models.BillingOrder.collection.updateOne(
        { orderId },
        { $set: { createdAt: new Date(Date.now() - minutesAgo * 60_000) } },
      );
      return orderId;
    };
    const paid = await make(40);
    const stale = [await make(30), await make(25), await make(20)];
    const fresh = [await make(5), await make(3), await make(1)];
    const { toss, set } = statefulToss();
    set(paid, 'IN_PROGRESS');

    await expect(reconcileWith(toss)(userId)).resolves.toEqual({ checked: 7, credited: 1 });
    expect(await statusOf(paid)).toBe('credited');
    expect(await Promise.all(stale.map(statusOf))).toEqual(['failed', 'failed', 'failed']);
    expect(await Promise.all(fresh.map(statusOf))).toEqual(['pending', 'pending', 'pending']);
    expect(await balanceOf(userId)).toBe(CREDITS);
  });
});
