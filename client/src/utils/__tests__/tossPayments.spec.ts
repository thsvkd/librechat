import {
  billingRedirectUrl,
  readTossRedirect,
  requestTossBillingAuth,
  requestTossPayment,
} from '../tossPayments';

/** The v2 standard SDK: `TossPayments(clientKey)` returns an object with only `payment`, and the
 *  payment methods live on `payment({ customerKey })`. There is deliberately no root
 *  `requestPayment`, as in the real SDK. */
function installSdk(anonymous: string | undefined = '@@ANONYMOUS') {
  const requestPayment = jest.fn().mockResolvedValue(undefined);
  const requestBillingAuth = jest.fn().mockResolvedValue(undefined);
  const payment = jest.fn(() => ({ requestPayment, requestBillingAuth }));
  const factory = jest.fn(() => ({ payment }));
  window.TossPayments = Object.assign(factory, anonymous ? { ANONYMOUS: anonymous } : {});
  return { factory, payment, requestPayment, requestBillingAuth };
}

afterEach(() => {
  delete window.TossPayments;
});

describe('requestTossPayment', () => {
  const request = {
    method: 'CARD' as const,
    amount: 5000,
    orderId: 'lc_user_12345678_tail',
    orderName: 'Top-up',
    customerName: 'minji',
    successUrl: 'https://app.example.com/billing/success',
    failUrl: 'https://app.example.com/billing/fail',
  };

  it('pays through payment({ customerKey }) with the v2 amount object and a full-page hand-off', async () => {
    const sdk = installSdk();
    await requestTossPayment({ clientKey: 'test_ck_public', request });

    expect(sdk.factory).toHaveBeenCalledWith('test_ck_public');
    expect(sdk.payment).toHaveBeenCalledWith({ customerKey: '@@ANONYMOUS' });
    expect(sdk.requestPayment).toHaveBeenCalledWith({
      ...request,
      amount: { currency: 'KRW', value: 5000 },
      windowTarget: 'self',
    });
  });

  it('falls back to the documented anonymous key when the SDK does not expose the constant', async () => {
    const sdk = installSdk(undefined);
    await requestTossPayment({ clientKey: 'test_ck_public', request });
    expect(sdk.payment).toHaveBeenCalledWith({ customerKey: '@@ANONYMOUS' });
  });
});

describe('requestTossBillingAuth', () => {
  it('registers the card for the account key with a full-page hand-off', async () => {
    const sdk = installSdk();
    const request = {
      method: 'CARD' as const,
      successUrl: 'https://app.example.com/billing/subscribe/success',
      failUrl: 'https://app.example.com/billing/fail',
    };
    await requestTossBillingAuth({
      clientKey: 'test_ck_public',
      customerKey: 'lc_cus_abc',
      request,
    });

    expect(sdk.payment).toHaveBeenCalledWith({ customerKey: 'lc_cus_abc' });
    expect(sdk.requestBillingAuth).toHaveBeenCalledWith({ ...request, windowTarget: 'self' });
  });
});

describe('billingRedirectUrl', () => {
  it('returns to the page origin by default', () => {
    expect(billingRedirectUrl('success')).toBe(`${window.location.origin}/billing/success`);
  });

  it('returns to the configured origin instead when billing.returnOrigin is set', () => {
    expect(billingRedirectUrl('subscribe/success', 'https://pay.example.com')).toBe(
      'https://pay.example.com/billing/subscribe/success',
    );
  });
});

describe('readTossRedirect', () => {
  it('reads the payment result parameters Toss appends to successUrl', () => {
    const search = '?paymentKey=pk_test_abc&orderId=lc_user_12345678_tail&amount=5000';
    expect(readTossRedirect(search)).toEqual({
      paymentKey: 'pk_test_abc',
      orderId: 'lc_user_12345678_tail',
      amount: 5000,
      code: undefined,
      message: undefined,
    });
  });

  it('reads the failure parameters Toss appends to failUrl', () => {
    const search = '?code=REJECT_CARD_PAYMENT&message=%EC%B9%B4%EB%93%9C%20%EA%B1%B0%EB%B6%80';
    const result = readTossRedirect(search);
    expect(result.code).toBe('REJECT_CARD_PAYMENT');
    expect(result.message).toBe('카드 거부');
    expect(result.paymentKey).toBeUndefined();
  });

  it('omits a non-numeric amount instead of poisoning it with NaN', () => {
    const result = readTossRedirect('?paymentKey=pk&orderId=o&amount=abc');
    expect(result.amount).toBeUndefined();
  });

  it('returns all-undefined for an empty query', () => {
    expect(readTossRedirect('')).toEqual({
      paymentKey: undefined,
      orderId: undefined,
      amount: undefined,
      code: undefined,
      message: undefined,
    });
  });
});
