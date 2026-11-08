import type { CreditableOrder } from './credits';
import type { TossClient } from './toss';
import {
  createConfirmPayment,
  createPlanResolver,
  TossUnavailableError,
  planWebhookTransition,
} from './confirm';

type TestOrder = CreditableOrder & { paymentKey?: string | null };

const pendingOrder: TestOrder = {
  orderId: 'lc_order',
  userId: '64a0000000000000000000aa',
  credits: 900_000,
  amountKrw: 5_000,
  status: 'pending',
};

function makeDeps(overrides?: { toss?: Partial<TossClient>; order?: TestOrder | null }) {
  const confirmed: TestOrder =
    overrides?.order !== undefined && (overrides.order as TestOrder).status === 'confirmed'
      ? (overrides.order as TestOrder)
      : { ...pendingOrder, status: 'confirmed' as const };
  const toss: TossClient = {
    confirmPayment: jest.fn().mockResolvedValue({ ok: true, status: 'DONE', paymentKey: 'pk_1' }),
    getPayment: jest.fn(),
    getPaymentByOrderId: jest.fn(),
    cancelPayment: jest.fn(),
    issueBillingKey: jest.fn(),
    chargeBillingKey: jest.fn(),
    ...overrides?.toss,
  };
  const findOrderByOrderId = jest
    .fn()
    .mockResolvedValue(overrides?.order === undefined ? confirmed : overrides.order);
  const markConfirmed = jest.fn().mockResolvedValue(confirmed);
  const markFailed = jest.fn().mockResolvedValue(true);
  const grantCredits = jest
    .fn()
    .mockResolvedValue({ ok: true, credited: confirmed.credits, transactionId: 'tx1' });
  return {
    toss,
    deps: { toss, findOrderByOrderId, markConfirmed, markFailed, grantCredits },
  };
}

const args = { userId: pendingOrder.userId, orderId: 'lc_order', paymentKey: 'pk_1' };

describe('createConfirmPayment', () => {
  it('confirms with the server-stored amount and grants once', async () => {
    const order = { ...pendingOrder, status: 'confirmed' as const };
    const { toss, deps } = makeDeps({ order });
    const confirm = createConfirmPayment(deps);

    await expect(confirm(args)).resolves.toEqual({ ok: true, status: 'credited' });
    expect(toss.confirmPayment).toHaveBeenCalledWith({
      paymentKey: 'pk_1',
      orderId: 'lc_order',
      amount: 5_000,
    });
    expect(deps.grantCredits).toHaveBeenCalled();
  });

  it('rejects an order owned by someone else without calling Toss', async () => {
    const { toss, deps } = makeDeps();
    const confirm = createConfirmPayment(deps);

    await expect(confirm({ ...args, userId: 'other' })).resolves.toEqual({
      ok: false,
      code: 'order_not_owned',
    });
    expect(toss.confirmPayment).not.toHaveBeenCalled();
  });

  it('keeps the order pending when Toss answers 5xx (outcome unknown)', async () => {
    const { deps } = makeDeps({
      order: pendingOrder,
      toss: {
        confirmPayment: jest
          .fn()
          .mockResolvedValue({ ok: false, code: 'unavailable', status: 503 }),
      },
    });
    const confirm = createConfirmPayment(deps);

    await expect(confirm(args)).rejects.toMatchObject({ code: 'toss_unavailable' });
    expect(deps.markFailed).not.toHaveBeenCalled();
  });

  it('never payment-confirms a billing-key subscription order', async () => {
    const { toss, deps } = makeDeps({ order: pendingOrder });
    const confirm = createConfirmPayment(deps);

    await expect(confirm({ ...args, orderId: 'lc_s0_sub_x' })).resolves.toEqual({
      ok: false,
      code: 'payment_not_confirmable',
    });
    expect(toss.confirmPayment).not.toHaveBeenCalled();
    expect(deps.markFailed).not.toHaveBeenCalled();
  });

  it('answers success without re-granting for a credited order', async () => {
    const { toss, deps } = makeDeps({ order: { ...pendingOrder, status: 'credited' as const } });
    const confirm = createConfirmPayment(deps);

    await expect(confirm(args)).resolves.toEqual({ ok: true, status: 'already_credited' });
    expect(toss.confirmPayment).not.toHaveBeenCalled();
    expect(deps.grantCredits).not.toHaveBeenCalled();
  });

  it('marks the order failed on a Toss rejection and returns a safe code', async () => {
    const { deps } = makeDeps({
      toss: {
        confirmPayment: jest.fn().mockResolvedValue({ ok: false, code: 'rejected', status: 400 }),
      },
    });
    const confirm = createConfirmPayment(deps);

    await expect(confirm(args)).resolves.toMatchObject({ ok: false, code: 'payment_rejected' });
    expect(deps.markFailed).toHaveBeenCalledWith('lc_order', 'toss_rejected');
  });

  it('throws a retryable error on transport failure without failing the order', async () => {
    const { deps } = makeDeps({
      toss: { confirmPayment: jest.fn().mockResolvedValue({ ok: false, code: 'network' }) },
    });
    const confirm = createConfirmPayment(deps);

    await expect(confirm(args)).rejects.toBeInstanceOf(TossUnavailableError);
    expect(deps.markFailed).not.toHaveBeenCalled();
  });

  it('does not grant when Toss confirms to a non-DONE state', async () => {
    const { deps } = makeDeps({
      toss: {
        confirmPayment: jest
          .fn()
          .mockResolvedValue({ ok: true, status: 'WAITING_FOR_DEPOSIT', paymentKey: 'pk_1' }),
      },
    });
    const confirm = createConfirmPayment(deps);

    await expect(confirm(args)).resolves.toMatchObject({
      ok: false,
      code: 'payment_not_confirmable',
      tossStatus: 'WAITING_FOR_DEPOSIT',
    });
    expect(deps.grantCredits).not.toHaveBeenCalled();
  });

  it('treats a lost grant race as already credited', async () => {
    const { deps } = makeDeps();
    deps.grantCredits.mockResolvedValue({ ok: false, code: 'order_not_confirmable' });
    deps.findOrderByOrderId
      .mockResolvedValueOnce({ ...pendingOrder, status: 'confirmed' as const })
      .mockResolvedValueOnce({ ...pendingOrder, status: 'credited' as const });
    const confirm = createConfirmPayment(deps);

    await expect(confirm(args)).resolves.toEqual({ ok: true, status: 'already_credited' });
  });
});

describe('planWebhookTransition', () => {
  it('ignores duplicate deliveries first', () => {
    expect(
      planWebhookTransition({
        eventType: 'CANCELED_PAYMENT',
        status: 'CANCELED',
        orderId: 'o1',
        paymentKey: 'pk',
        orderStatus: 'credited',
        duplicate: true,
      }),
    ).toEqual({ action: 'ignore', reason: 'duplicate' });
  });

  it('routes cancellations to credit recovery regardless of order state', () => {
    expect(
      planWebhookTransition({
        eventType: 'CANCELED_PAYMENT',
        status: 'CANCELED',
        orderId: 'o1',
        orderStatus: 'credited',
        duplicate: false,
      }),
    ).toEqual({ action: 'recover_credits', orderId: 'o1' });
  });

  it('recovers a missed confirm only for an uncredited DONE payment', () => {
    expect(
      planWebhookTransition({
        eventType: 'PAYMENT_STATUS_CHANGED',
        status: 'DONE',
        orderId: 'o1',
        paymentKey: 'pk',
        orderStatus: 'confirmed',
        duplicate: false,
      }),
    ).toEqual({ action: 'confirm_and_grant', orderId: 'o1', paymentKey: 'pk' });

    expect(
      planWebhookTransition({
        eventType: 'PAYMENT_STATUS_CHANGED',
        status: 'DONE',
        orderId: 'o1',
        paymentKey: 'pk',
        orderStatus: 'credited',
        duplicate: false,
      }),
    ).toEqual({ action: 'ignore', reason: 'irrelevant' });
  });
});

describe('createPlanResolver', () => {
  const plans = [
    { planId: 'topup_5k', kind: 'topup' as const, amountKrw: 5000, credits: 900000 },
    { planId: 'premium_monthly', kind: 'subscription' as const, amountKrw: 9900, credits: 2000000 },
  ];

  it('resolves configured plans by id', () => {
    const resolve = createPlanResolver(plans, true);
    expect(resolve('topup_5k')).toEqual(plans[0]);
    expect(resolve('premium_monthly')).toEqual(plans[1]);
  });

  it('resolves nothing for an unknown id, a disabled catalog, or missing plans', () => {
    expect(createPlanResolver(plans, true)('hacked')).toBeNull();
    expect(createPlanResolver(plans, false)('topup_5k')).toBeNull();
    expect(createPlanResolver(undefined, true)('topup_5k')).toBeNull();
  });

  it('keeps the last definition for duplicate ids (schema rejects duplicates at load)', () => {
    const resolve = createPlanResolver([plans[0], { ...plans[0], amountKrw: 1 }], true);
    expect(resolve('topup_5k')?.amountKrw).toBe(1);
  });
});
