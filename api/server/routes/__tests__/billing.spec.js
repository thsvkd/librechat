/* Plans moved from a hard-coded table to librechat.yaml (`billing.plans`), so the route resolves
   them through the app config; this mock stands in for the loaded config. */
const testPlans = [
  { planId: 'topup_5k', kind: 'topup', amountKrw: 5000, credits: 900000 },
  { planId: 'premium_monthly', kind: 'subscription', amountKrw: 9900, credits: 2000000 },
];

jest.mock('~/models', () => ({
  createBillingOrder: jest.fn(),
  findBillingOrderByOrderId: jest.fn(),
  findBillingOrdersByUser: jest.fn(),
  findBalanceByUser: jest.fn(),
}));

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (_req, _res, next) => next(),
}));

jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn(async () => ({ billing: { enabled: true, plans: testPlans } })),
}));

/* The confirm pipeline is unit-tested in packages/api against the same createConfirmPayment;
   here the route's own contract (status mapping, safe payloads) is what needs isolation. */
const mockConfirmPayment = jest.fn();
const mockReconcile = jest.fn();
jest.mock('../../services/billingConfirmService', () => ({
  confirmPayment: (args) => mockConfirmPayment(args),
  reconcilePendingOrders: (args) => mockReconcile(args),
  getTossClient: jest.fn(),
}));

const express = require('express');
const request = require('supertest');
const db = require('~/models');

const userId = '64a000000000000000000001';

function createApp() {
  const router = require('../billing');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = {
      _id: userId,
      role: 'USER',
      get id() {
        return userId;
      },
    };
    next();
  });
  app.use('/api/billing', router);
  return app;
}

const originalSecret = process.env.TOSS_SECRET_KEY;
beforeEach(() => {
  jest.clearAllMocks();
  process.env.TOSS_SECRET_KEY = 'sk_test_local';
});
afterAll(() => {
  if (originalSecret === undefined) delete process.env.TOSS_SECRET_KEY;
  else process.env.TOSS_SECRET_KEY = originalSecret;
});

const { getAppConfig } = require('~/server/services/Config');

describe('POST /api/billing/orders', () => {
  it('returns 404 when billing is not configured', async () => {
    delete process.env.TOSS_SECRET_KEY;
    const res = await request(createApp()).post('/api/billing/orders').send({ planId: 'topup_5k' });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('billing_disabled');
  });

  it('rejects an unknown plan without touching the store', async () => {
    const res = await request(createApp()).post('/api/billing/orders').send({ planId: 'hacked' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('unknown_plan');
    expect(db.createBillingOrder).not.toHaveBeenCalled();
  });

  it('creates a pending order with the configured price for a known plan', async () => {
    db.createBillingOrder.mockResolvedValue({ orderId: 'lc_x' });
    const res = await request(createApp()).post('/api/billing/orders').send({ planId: 'topup_5k' });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ amountKrw: 5000, credits: 900000, planId: 'topup_5k' });
    expect(res.body.orderId).toMatch(/^lc_/);
    expect(db.createBillingOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        userId,
        kind: 'topup',
        planId: 'topup_5k',
        amountKrw: 5000,
        credits: 900000,
      }),
    );
  });

  it('refuses a configured-but-disabled plan catalog with unknown_plan', async () => {
    getAppConfig.mockImplementationOnce(async () => ({
      billing: { enabled: false, plans: testPlans },
    }));
    const res = await request(createApp()).post('/api/billing/orders').send({ planId: 'topup_5k' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('unknown_plan');
    expect(db.createBillingOrder).not.toHaveBeenCalled();
  });

  it('surfaces a store failure as a stable code without order details', async () => {
    db.createBillingOrder.mockRejectedValue(new Error('mongo down'));
    const res = await request(createApp()).post('/api/billing/orders').send({ planId: 'topup_5k' });
    expect(res.status).toBe(500);
    expect(res.body.code).toBe('order_create_failed');
    expect(JSON.stringify(res.body)).not.toContain('mongo');
  });
});

describe('POST /api/billing/confirm', () => {
  it('maps a credited outcome to the live balance', async () => {
    mockConfirmPayment.mockResolvedValue({ ok: true, status: 'credited' });
    db.findBalanceByUser.mockResolvedValue({ tokenCredits: 900000 });

    const res = await request(createApp())
      .post('/api/billing/confirm')
      .send({ paymentKey: 'pk_1', orderId: 'lc_order' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, status: 'credited', tokenCredits: 900000 });
    expect(mockConfirmPayment).toHaveBeenCalledWith({
      userId,
      orderId: 'lc_order',
      paymentKey: 'pk_1',
    });
  });

  it('maps ownership failures to 404 and payment failures to 402 with safe codes', async () => {
    mockConfirmPayment.mockResolvedValueOnce({ ok: false, code: 'order_not_owned' });
    const owned = await request(createApp())
      .post('/api/billing/confirm')
      .send({ paymentKey: 'pk_1', orderId: 'lc_order' });
    expect(owned.status).toBe(404);

    mockConfirmPayment.mockResolvedValueOnce({ ok: false, code: 'payment_rejected' });
    const rejected = await request(createApp())
      .post('/api/billing/confirm')
      .send({ paymentKey: 'pk_1', orderId: 'lc_order' });
    expect(rejected.status).toBe(402);
    expect(rejected.body).toEqual({ ok: false, code: 'payment_rejected' });
  });

  it('maps a transport failure to a retryable 502', async () => {
    const unavailable = new Error('Payment provider unavailable');
    unavailable.code = 'toss_unavailable';
    mockConfirmPayment.mockRejectedValue(unavailable);

    const res = await request(createApp())
      .post('/api/billing/confirm')
      .send({ paymentKey: 'pk_1', orderId: 'lc_order' });

    expect(res.status).toBe(502);
    expect(res.body.code).toBe('toss_unavailable');
  });

  it('refuses a malformed request body', async () => {
    const res = await request(createApp()).post('/api/billing/confirm').send({ orderId: 42 });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_request');
    expect(mockConfirmPayment).not.toHaveBeenCalled();
  });
});

describe('POST /api/billing/reconcile', () => {
  it('returns 404 when billing is not configured', async () => {
    delete process.env.TOSS_SECRET_KEY;
    const res = await request(createApp()).post('/api/billing/reconcile');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('billing_disabled');
    expect(mockReconcile).not.toHaveBeenCalled();
  });

  it('reconciles only the caller, over the configured window, and answers counts only', async () => {
    getAppConfig.mockImplementationOnce(async () => ({
      billing: { enabled: true, plans: testPlans, reconcileWindowMinutes: 30 },
    }));
    mockReconcile.mockResolvedValue({ checked: 2, credited: 1, extra: 'pk_secret' });

    const res = await request(createApp())
      .post('/api/billing/reconcile')
      .send({ userId: '64a0000000000000000000ff' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ checked: 2, credited: 1 });
    expect(mockReconcile).toHaveBeenCalledWith({ userId, windowMs: 30 * 60_000 });
  });

  it('defaults the window to 60 minutes', async () => {
    mockReconcile.mockResolvedValue({ checked: 0, credited: 0 });
    await request(createApp()).post('/api/billing/reconcile');
    expect(mockReconcile).toHaveBeenCalledWith({ userId, windowMs: 60 * 60_000 });
  });

  it('surfaces a failure as a stable code without details', async () => {
    mockReconcile.mockRejectedValue(new Error('mongo down'));
    const res = await request(createApp()).post('/api/billing/reconcile');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ code: 'reconcile_failed' });
  });
});

describe('GET /api/billing/orders', () => {
  it('lists only the caller’s orders with plain fields', async () => {
    db.findBillingOrdersByUser.mockResolvedValue([
      {
        orderId: 'lc_a',
        planId: 'topup_5k',
        kind: 'topup',
        amountKrw: 5000,
        credits: 900000,
        status: 'credited',
        createdAt: new Date('2026-11-08'),
      },
    ]);

    const res = await request(createApp()).get('/api/billing/orders');

    expect(res.status).toBe(200);
    expect(db.findBillingOrdersByUser).toHaveBeenCalledWith(userId);
    expect(res.body.orders[0]).toEqual({
      orderId: 'lc_a',
      planId: 'topup_5k',
      kind: 'topup',
      amountKrw: 5000,
      credits: 900000,
      status: 'credited',
      createdAt: '2026-11-08T00:00:00.000Z',
    });
  });
});
