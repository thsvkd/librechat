const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels } = require('@librechat/data-schemas');

/* Only the Toss client is faked; everything else is the production wiring over the real db. */
const mockToss = {
  confirmPayment: jest.fn(),
  getPaymentByOrderId: jest.fn(),
  cancelPayment: jest.fn(),
};
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  createTossClient: () => mockToss,
}));

let mongoServer;
let db;
let service;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  db = require('~/models');
  service = require('./billingConfirmService');
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  jest.clearAllMocks();
  for (const name of ['BillingOrder', 'Balance', 'Transaction']) {
    await mongoose.models[name].deleteMany({});
  }
});

const { createOrderId } = jest.requireActual('@librechat/api');

async function pendingOrder() {
  const userId = new mongoose.Types.ObjectId().toString();
  const orderId = createOrderId(userId);
  await db.createBillingOrder({
    userId,
    orderId,
    kind: 'topup',
    planId: 'topup_5k',
    amountKrw: 5000,
    credits: 900000,
  });
  return { userId, orderId };
}

const balanceOf = async (userId) =>
  (await db.findBalanceByUser(userId, { applyReset: false }))?.tokenCredits ?? 0;

describe('billingConfirmService wiring', () => {
  it('reconciles an IN_PROGRESS payment through confirm, grant and ledger exactly once', async () => {
    const { userId, orderId } = await pendingOrder();
    mockToss.getPaymentByOrderId.mockResolvedValue({
      ok: true,
      status: 'IN_PROGRESS',
      paymentKey: 'pk_live',
      totalAmount: 5000,
    });
    mockToss.confirmPayment.mockResolvedValue({ ok: true, status: 'DONE', paymentKey: 'pk_live' });

    const window = { userId, windowMs: 60 * 60_000 };
    await expect(service.reconcilePendingOrders(window)).resolves.toEqual({
      checked: 1,
      credited: 1,
    });
    await expect(service.reconcilePendingOrders(window)).resolves.toEqual({
      checked: 0,
      credited: 0,
    });

    expect(mockToss.confirmPayment).toHaveBeenCalledWith({
      paymentKey: 'pk_live',
      orderId,
      amount: 5000,
    });
    expect(await balanceOf(userId)).toBe(900000);
    const order = await db.findBillingOrderByOrderId(orderId);
    expect(order.status).toBe('credited');
    expect(order.paymentKey).toBe('pk_live');
    const ledger = await mongoose.models.Transaction.find({ messageId: orderId }).lean();
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ context: 'paymentTopup', rawAmount: 900000 });
  });

  it('settles a DONE payment without asking Toss to confirm it again', async () => {
    const { userId, orderId } = await pendingOrder();
    mockToss.getPaymentByOrderId.mockResolvedValue({
      ok: true,
      status: 'DONE',
      paymentKey: 'pk_done',
      totalAmount: 5000,
    });

    await expect(
      service.reconcilePendingOrders({ userId, windowMs: 60 * 60_000 }),
    ).resolves.toEqual({ checked: 1, credited: 1 });
    expect(mockToss.confirmPayment).not.toHaveBeenCalled();
    expect(await balanceOf(userId)).toBe(900000);
    expect((await db.findBillingOrderByOrderId(orderId)).status).toBe('credited');
  });

  it('credits a client confirm once and answers a replay with already_credited', async () => {
    const { userId, orderId } = await pendingOrder();
    mockToss.confirmPayment.mockResolvedValue({ ok: true, status: 'DONE', paymentKey: 'pk_c' });

    const args = { userId, orderId, paymentKey: 'pk_c' };
    await expect(service.confirmPayment(args)).resolves.toEqual({ ok: true, status: 'credited' });
    await expect(service.confirmPayment(args)).resolves.toEqual({
      ok: true,
      status: 'already_credited',
    });
    expect(await balanceOf(userId)).toBe(900000);
  });
});
