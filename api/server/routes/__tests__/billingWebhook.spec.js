jest.mock('~/models', () => ({
  claimBillingEvent: jest.fn(),
  findBillingOrderByOrderId: jest.fn(),
  setBillingOrderLifecycle: jest.fn(),
  deleteBillingEventByEventId: jest.fn(),
}));

const mockConfirmPayment = jest.fn();
const mockRefundCredits = jest.fn();
jest.mock('../../services/billingConfirmService', () => ({
  confirmPayment: (args) => mockConfirmPayment(args),
  refundCredits: (args) => mockRefundCredits(args),
  getTossClient: jest.fn(),
}));

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const db = require('~/models');

const SECURITY_KEY = 'whsk_test_key';

function createApp() {
  const router = require('../billingWebhook');
  const app = express();
  /* Production mounts the route before the global JSON parser ever sees this path; mirroring
     that order here keeps the raw body byte-exact for the HMAC. */
  app.use('/api/billing', router);
  app.use(express.json());
  return app;
}

function sign(rawBody, transmissionTime, key = SECURITY_KEY) {
  const signature = crypto
    .createHmac('sha256', key)
    .update(`${transmissionTime}.${rawBody}`)
    .digest('base64');
  return `v1:${signature}`;
}

function signedRequest(rawBody, { key = SECURITY_KEY, signatureHeader, transmissionTime } = {}) {
  const time = transmissionTime ?? new Date().toISOString();
  const headers = { 'tosspayments-webhook-transmission-time': time };
  if (signatureHeader !== undefined) {
    headers['tosspayments-webhook-signature'] = signatureHeader;
  } else {
    headers['tosspayments-webhook-signature'] = sign(rawBody, time, key);
  }
  return request(createApp())
    .post('/api/billing/webhook')
    .set('Content-Type', 'application/json')
    .set(headers)
    .send(rawBody);
}

const originalKey = process.env.TOSS_WEBHOOK_SECURITY_KEY;
beforeEach(() => {
  jest.clearAllMocks();
  process.env.TOSS_WEBHOOK_SECURITY_KEY = SECURITY_KEY;
});
afterAll(() => {
  if (originalKey === undefined) delete process.env.TOSS_WEBHOOK_SECURITY_KEY;
  else process.env.TOSS_WEBHOOK_SECURITY_KEY = originalKey;
});

const doneEvent = {
  eventType: 'PAYMENT_STATUS_CHANGED',
  data: { paymentKey: 'pk_1', orderId: 'lc_order', status: 'DONE', eventId: 'evt-1' },
};

describe('POST /api/billing/webhook', () => {
  it('returns 404 when no webhook security key is configured', async () => {
    delete process.env.TOSS_WEBHOOK_SECURITY_KEY;
    const res = await signedRequest(JSON.stringify(doneEvent));
    expect(res.status).toBe(404);
  });

  it('rejects an unsigned or wrongly-signed body before parsing it', async () => {
    const body = JSON.stringify({ eventType: 'x', data: { orderId: 'evil' } });

    const noSig = await request(createApp())
      .post('/api/billing/webhook')
      .set('Content-Type', 'application/json')
      .send(body);
    expect(noSig.status).toBe(400);
    expect(noSig.body.code).toBe('webhook_invalid_signature');

    const badSig = await signedRequest(body, { key: 'wrong_key' });
    expect(badSig.status).toBe(400);
    expect(db.claimBillingEvent).not.toHaveBeenCalled();
  });

  it('accepts a signed DONE event for an uncredited order and runs the confirm pipeline', async () => {
    db.claimBillingEvent.mockResolvedValue(true);
    db.findBillingOrderByOrderId.mockResolvedValue({
      orderId: 'lc_order',
      userId: 'u1',
      status: 'confirmed',
    });
    mockConfirmPayment.mockResolvedValue({ ok: true, status: 'credited' });

    const res = await signedRequest(JSON.stringify(doneEvent));

    expect(res.status).toBe(200);
    expect(db.claimBillingEvent).toHaveBeenCalledWith(
      expect.objectContaining({ orderId: 'lc_order', eventId: 'evt-1' }),
    );
    expect(mockConfirmPayment).toHaveBeenCalledWith({
      userId: 'u1',
      orderId: 'lc_order',
      paymentKey: 'pk_1',
    });
  });

  it('short-circuits a duplicate delivery without touching orders', async () => {
    db.claimBillingEvent.mockResolvedValue(false);

    const res = await signedRequest(JSON.stringify(doneEvent));

    expect(res.status).toBe(200);
    expect(res.body.duplicate).toBe(true);
    expect(mockConfirmPayment).not.toHaveBeenCalled();
  });

  it('recovers the proportional part of a partial-cancel snapshot', async () => {
    db.claimBillingEvent.mockResolvedValue(true);
    db.findBillingOrderByOrderId.mockResolvedValue({
      orderId: 'lc_order',
      userId: 'u1',
      status: 'credited',
    });
    mockRefundCredits.mockResolvedValue({ ok: true, status: 'recovered', recovered: 180000 });

    const partial = {
      eventType: 'PAYMENT_STATUS_CHANGED',
      data: {
        paymentKey: 'pk_1',
        orderId: 'lc_order',
        status: 'PARTIAL_CANCELED',
        canceledAmount: 1000,
        eventId: 'evt-3',
      },
    };
    const res = await signedRequest(JSON.stringify(partial));

    expect(res.status).toBe(200);
    expect(mockRefundCredits).toHaveBeenCalledWith({
      orderId: 'lc_order',
      cancelAmountKrw: 1000,
      cancelReason: 'webhook_partial_cancel',
    });
  });

  it('records a PARTIAL_CANCELED lifecycle without an amount to recover', async () => {
    db.claimBillingEvent.mockResolvedValue(true);
    db.findBillingOrderByOrderId.mockResolvedValue({
      orderId: 'lc_order',
      userId: 'u1',
      status: 'credited',
    });
    db.setBillingOrderLifecycle.mockResolvedValue(true);

    const partial = {
      eventType: 'PARTIAL_CANCELED',
      data: {
        paymentKey: 'pk_1',
        orderId: 'lc_order',
        status: 'PARTIAL_CANCELED',
        eventId: 'evt-4',
      },
    };
    const res = await signedRequest(JSON.stringify(partial));

    expect(res.status).toBe(200);
    expect(db.setBillingOrderLifecycle).toHaveBeenCalledWith(
      'lc_order',
      'canceled',
      'PARTIAL_CANCELED',
    );
    expect(mockRefundCredits).not.toHaveBeenCalled();
  });

  it('records a cancellation lifecycle without re-granting', async () => {
    db.claimBillingEvent.mockResolvedValue(true);
    db.findBillingOrderByOrderId.mockResolvedValue({
      orderId: 'lc_order',
      userId: 'u1',
      status: 'credited',
    });
    db.setBillingOrderLifecycle.mockResolvedValue(true);
    mockRefundCredits.mockResolvedValue({ ok: true, status: 'recovered', recovered: 900000 });

    const canceled = {
      eventType: 'CANCELED_PAYMENT',
      data: { paymentKey: 'pk_1', orderId: 'lc_order', status: 'CANCELED', eventId: 'evt-2' },
    };
    const res = await signedRequest(JSON.stringify(canceled));

    expect(res.status).toBe(200);
    expect(db.setBillingOrderLifecycle).toHaveBeenCalledWith(
      'lc_order',
      'canceled',
      'CANCELED_PAYMENT',
    );
    expect(mockConfirmPayment).not.toHaveBeenCalled();
  });

  it('ignores a signed event for an already-credited order', async () => {
    db.claimBillingEvent.mockResolvedValue(true);
    db.findBillingOrderByOrderId.mockResolvedValue({
      orderId: 'lc_order',
      userId: 'u1',
      status: 'credited',
    });

    const res = await signedRequest(JSON.stringify(doneEvent));

    expect(res.status).toBe(200);
    expect(mockConfirmPayment).not.toHaveBeenCalled();
  });

  it('releases the event claim when processing fails so redelivery retries', async () => {
    db.claimBillingEvent.mockResolvedValue(true);
    db.findBillingOrderByOrderId.mockRejectedValue(new Error('mongo down'));
    db.deleteBillingEventByEventId.mockResolvedValue({ deletedCount: 1 });

    const res = await signedRequest(JSON.stringify(doneEvent));

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('webhook_processing_failed');
    expect(db.deleteBillingEventByEventId).toHaveBeenCalledWith('evt-1');
  });

  it('rejects a signed but structurally invalid body', async () => {
    const res = await signedRequest(JSON.stringify({ nope: true }));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('webhook_malformed_body');
  });
});
