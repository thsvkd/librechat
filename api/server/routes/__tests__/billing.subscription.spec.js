jest.mock('~/models', () => ({
  createBillingOrder: jest.fn(),
  findBillingSubscriptionByUser: jest.fn(),
  findBalanceByUser: jest.fn(),
}));

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (_req, _res, next) => next(),
}));

jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn(async () => ({
    billing: {
      enabled: true,
      plans: [
        {
          planId: 'premium_monthly',
          kind: 'subscription',
          amountKrw: 9900,
          credits: 2000000,
          periodDays: 31,
        },
      ],
      subscription: { enabled: true },
    },
  })),
}));

jest.mock('../../services/billingConfirmService', () => ({
  confirmPayment: jest.fn(),
  getTossClient: jest.fn(),
}));

/* The subscription flows run against mongodb-memory-server in packages/api; this suite isolates
   the route contract: gating, status mapping and what reaches the client. */
const mockService = { subscribe: jest.fn(), cancel: jest.fn(), renewDue: jest.fn() };
const mockGetService = jest.fn(() => mockService);
jest.mock('../../services/billingSubscriptionService', () => ({
  getSubscriptionService: (appConfig) => mockGetService(appConfig),
}));

const express = require('express');
const request = require('supertest');
const db = require('~/models');

const userId = '64a000000000000000000001';
const period = {
  planId: 'premium_monthly',
  status: 'active',
  periodStart: new Date('2026-11-08T00:00:00Z'),
  periodEnd: new Date('2026-12-09T00:00:00Z'),
  graceUntil: null,
};

function createApp() {
  const router = require('../billing');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { _id: userId, id: userId, role: 'USER' };
    next();
  });
  app.use('/api/billing', router);
  return app;
}

const originalSecret = process.env.TOSS_SECRET_KEY;
beforeEach(() => {
  jest.clearAllMocks();
  mockGetService.mockImplementation(() => mockService);
  process.env.TOSS_SECRET_KEY = 'sk_test_local';
});
afterAll(() => {
  if (originalSecret === undefined) delete process.env.TOSS_SECRET_KEY;
  else process.env.TOSS_SECRET_KEY = originalSecret;
});

describe('GET /api/billing/subscription', () => {
  it('returns the view and customerKey but never the stored billing key', async () => {
    db.findBillingSubscriptionByUser.mockResolvedValue({
      _id: 'sub1',
      userId,
      customerKey: `lc-user=${userId}`,
      billingKey: 'bk_must_not_leak',
      failCount: 0,
      nextChargeAt: period.periodEnd,
      ...period,
    });
    const res = await request(createApp()).get('/api/billing/subscription');

    expect(res.status).toBe(200);
    expect(res.body.customerKey).toBe(`lc-user=${userId}`);
    expect(res.body.subscription).toEqual({
      planId: 'premium_monthly',
      status: 'active',
      pending: false,
      periodStart: '2026-11-08T00:00:00.000Z',
      periodEnd: '2026-12-09T00:00:00.000Z',
      graceUntil: null,
    });
    expect(JSON.stringify(res.body)).not.toContain('bk_must_not_leak');
  });

  it('answers 404 when recurring billing is off, and when billing has no secret', async () => {
    mockGetService.mockReturnValueOnce(null);
    const off = await request(createApp()).get('/api/billing/subscription');
    expect(off.status).toBe(404);
    expect(off.body.code).toBe('subscriptions_disabled');

    delete process.env.TOSS_SECRET_KEY;
    const unset = await request(createApp()).get('/api/billing/subscription');
    expect(unset.status).toBe(404);
    expect(unset.body.code).toBe('billing_disabled');
  });

  it('maps a store failure to a stable code', async () => {
    db.findBillingSubscriptionByUser.mockRejectedValue(new Error('mongo down'));
    const res = await request(createApp()).get('/api/billing/subscription');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ code: 'subscription_read_failed' });
  });
});

describe('POST /api/billing/subscription', () => {
  const body = { planId: 'premium_monthly', authKey: 'auth_1', customerKey: `lc-user=${userId}` };

  it('starts the subscription for the authenticated user', async () => {
    mockService.subscribe.mockResolvedValue({ ok: true, subscription: period });
    const res = await request(createApp()).post('/api/billing/subscription').send(body);

    expect(res.status).toBe(201);
    expect(res.body.subscription.status).toBe('active');
    expect(mockService.subscribe).toHaveBeenCalledWith({ userId, ...body });
  });

  it.each([
    ['already_subscribed', 409],
    ['subscription_pending', 409],
    ['auth_key_reused', 409],
    ['charge_rejected', 402],
    ['billing_auth_rejected', 402],
    ['customer_key_mismatch', 400],
    ['toss_unavailable', 502],
  ])('maps %s to %i with only the code', async (code, status) => {
    mockService.subscribe.mockResolvedValue({ ok: false, code });
    const res = await request(createApp()).post('/api/billing/subscription').send(body);
    expect(res.status).toBe(status);
    expect(res.body).toEqual({ ok: false, code });
  });

  it('rejects a malformed body before reaching the service', async () => {
    const res = await request(createApp())
      .post('/api/billing/subscription')
      .send({ planId: 'premium_monthly', authKey: 42 });
    expect(res.status).toBe(400);
    expect(mockService.subscribe).not.toHaveBeenCalled();
  });

  it('hides an unexpected failure behind a stable code', async () => {
    mockService.subscribe.mockRejectedValue(new Error('Toss said: card 1234-5678 refused'));
    const res = await request(createApp()).post('/api/billing/subscription').send(body);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ ok: false, code: 'subscription_start_failed' });
  });
});

describe('DELETE /api/billing/subscription', () => {
  it('cancels and reports a missing subscription as not_subscribed', async () => {
    mockService.cancel.mockResolvedValueOnce({
      ok: true,
      subscription: { ...period, status: 'canceled' },
    });
    const done = await request(createApp()).delete('/api/billing/subscription');
    expect(done.status).toBe(200);
    expect(done.body.subscription.status).toBe('canceled');
    expect(mockService.cancel).toHaveBeenCalledWith(userId);

    mockService.cancel.mockResolvedValueOnce({ ok: false, code: 'not_subscribed' });
    const none = await request(createApp()).delete('/api/billing/subscription');
    expect(none.status).toBe(404);
    expect(none.body).toEqual({ ok: false, code: 'not_subscribed' });

    mockService.cancel.mockResolvedValueOnce({ ok: false, code: 'renewal_in_progress' });
    const busy = await request(createApp()).delete('/api/billing/subscription');
    expect(busy.status).toBe(409);
    expect(busy.body).toEqual({ ok: false, code: 'renewal_in_progress' });

    mockService.cancel.mockResolvedValueOnce({ ok: false, code: 'subscription_pending' });
    const pending = await request(createApp()).delete('/api/billing/subscription');
    expect(pending.status).toBe(409);
    expect(pending.body).toEqual({ ok: false, code: 'subscription_pending' });
  });
});

describe('POST /api/billing/orders with subscriptions on', () => {
  it('refuses to sell a subscription plan as a one-off order', async () => {
    const res = await request(createApp())
      .post('/api/billing/orders')
      .send({ planId: 'premium_monthly' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('unknown_plan');
    expect(db.createBillingOrder).not.toHaveBeenCalled();
  });
});
