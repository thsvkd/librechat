import { readTossRedirect } from '../tossPayments';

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
