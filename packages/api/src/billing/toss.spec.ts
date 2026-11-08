import type { TossFailureCode } from './toss';
import { createTossClient, isUncertainFailure } from './toss';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('createTossClient', () => {
  const secretKey = 'sk_test_sample';

  it('confirms with Basic auth, the given amount and an idempotency key', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(jsonResponse({ status: 'DONE', paymentKey: 'pk_1' }));
    const client = createTossClient({ secretKey, fetchImpl: fetchImpl as never });

    const result = await client.confirmPayment({
      paymentKey: 'pk_1',
      orderId: 'lc_o1',
      amount: 5000,
    });

    expect(result).toEqual({ ok: true, status: 'DONE', paymentKey: 'pk_1' });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.tosspayments.com/v1/payments/confirm');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe(
      `Basic ${Buffer.from(`${secretKey}:`).toString('base64')}`,
    );
    expect(init.headers['Idempotency-Key']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(JSON.parse(init.body)).toEqual({ paymentKey: 'pk_1', orderId: 'lc_o1', amount: 5000 });
  });

  it('derives the same idempotency key for the same payment, so retries are safe', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(jsonResponse({ status: 'DONE', paymentKey: 'pk_1' }));
    const client = createTossClient({ secretKey, fetchImpl: fetchImpl as never });
    const call = () =>
      client.confirmPayment({ paymentKey: 'pk_1', orderId: 'lc_o1', amount: 5000 });

    await call();
    await call();

    const keys = fetchImpl.mock.calls.map(([, init]) => init.headers['Idempotency-Key']);
    expect(keys[0]).toBe(keys[1]);
  });

  it('maps 404 to not_found and non-2xx to rejected without retaining the body', async () => {
    const fetch404 = jest
      .fn()
      .mockResolvedValue(jsonResponse({ message: '찾을 수 없습니다' }, 404));
    const client404 = createTossClient({ secretKey, fetchImpl: fetch404 as never });
    await expect(client404.getPayment('pk_x')).resolves.toEqual({
      ok: false,
      code: 'not_found',
      status: 404,
    });

    const fetch400 = jest
      .fn()
      .mockResolvedValue(jsonResponse({ code: 'REJECT_CARD_PAYMENT', message: '카드 거부' }, 400));
    const client400 = createTossClient({ secretKey, fetchImpl: fetch400 as never });
    const rejected = await client400.confirmPayment({ paymentKey: 'pk', orderId: 'o', amount: 1 });
    expect(rejected).toEqual({ ok: false, code: 'rejected', status: 400 });
    expect(JSON.stringify(rejected)).not.toContain('카드 거부');
  });

  it('maps auth failure to unauthorized', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(jsonResponse({}, 403));
    const client = createTossClient({ secretKey, fetchImpl: fetchImpl as never });
    await expect(client.getPayment('pk')).resolves.toMatchObject({
      ok: false,
      code: 'unauthorized',
    });
  });

  it('maps transport failure to network', async () => {
    const fetchImpl = jest.fn().mockRejectedValue(new Error('socket hang up'));
    const client = createTossClient({ secretKey, fetchImpl: fetchImpl as never });
    await expect(
      client.confirmPayment({ paymentKey: 'pk', orderId: 'o', amount: 1 }),
    ).resolves.toEqual({ ok: false, code: 'network' });
  });

  it('reads status, amount and cancellation from a payment lookup', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(
        jsonResponse({ status: 'CANCELED', amount: 5000, canceledAt: '2026-11-08T00:00:00Z' }),
      );
    const client = createTossClient({ secretKey, fetchImpl: fetchImpl as never });

    await expect(client.getPayment('pk_1')).resolves.toEqual({
      ok: true,
      status: 'CANCELED',
      amount: 5000,
      canceled: true,
    });
  });

  it('looks a payment up by orderId and keeps only status, paymentKey and totalAmount', async () => {
    /* The shape Toss returns for an authenticated payment nobody confirmed yet. */
    const fetchImpl = jest.fn().mockResolvedValue(
      jsonResponse({
        mId: 'tvivarepublica',
        status: 'IN_PROGRESS',
        orderId: 'lc_o1',
        paymentKey: 'pk_in_progress',
        totalAmount: 5000,
        balanceAmount: 5000,
        requestedAt: '2026-11-08T10:00:00+09:00',
        approvedAt: null,
        card: { number: '43301234****123*' },
      }),
    );
    const client = createTossClient({ secretKey, fetchImpl: fetchImpl as never });

    const result = await client.getPaymentByOrderId('lc_o1/x');

    expect(result).toEqual({
      ok: true,
      status: 'IN_PROGRESS',
      paymentKey: 'pk_in_progress',
      totalAmount: 5000,
    });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.tosspayments.com/v1/payments/orders/lc_o1%2Fx');
    expect(init.method).toBe('GET');
    expect(init.headers.Authorization).toBe(
      `Basic ${Buffer.from(`${secretKey}:`).toString('base64')}`,
    );
    expect(init.headers['Idempotency-Key']).toBeUndefined();
  });

  it('maps an unknown orderId to not_found and a key-less body to malformed', async () => {
    const fetch404 = jest
      .fn()
      .mockResolvedValue(
        jsonResponse(
          { code: 'NOT_FOUND_PAYMENT', message: '존재하지 않는 결제 정보 입니다.' },
          404,
        ),
      );
    const missing = await createTossClient({
      secretKey,
      fetchImpl: fetch404 as never,
    }).getPaymentByOrderId('lc_none');
    expect(missing).toEqual({ ok: false, code: 'not_found', status: 404 });
    expect(JSON.stringify(missing)).not.toContain('NOT_FOUND_PAYMENT');

    const fetchKeyless = jest
      .fn()
      .mockResolvedValue(jsonResponse({ status: 'IN_PROGRESS', totalAmount: 5000 }));
    await expect(
      createTossClient({ secretKey, fetchImpl: fetchKeyless as never }).getPaymentByOrderId('o'),
    ).resolves.toEqual({ ok: false, code: 'malformed_response' });
  });

  it('refuses to parse a malformed success body into a grantable state', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(jsonResponse({ unexpected: true }));
    const client = createTossClient({ secretKey, fetchImpl: fetchImpl as never });
    await expect(
      client.confirmPayment({ paymentKey: 'pk', orderId: 'o', amount: 1 }),
    ).resolves.toEqual({ ok: false, code: 'malformed_response' });
  });

  it('cancels with the reason header, a body amount and a deterministic idempotency key', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      jsonResponse({
        status: 'CANCELED',
        amount: 5000,
        canceledAmount: 5000,
        cancelableAmount: 0,
      }),
    );
    const client = createTossClient({ secretKey, fetchImpl: fetchImpl as never });

    const result = await client.cancelPayment({
      paymentKey: 'pk_1',
      cancelReason: 'webhook_cancellation',
    });

    expect(result).toEqual({ ok: true, status: 'CANCELED', canceledAmount: 5000 });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.tosspayments.com/v1/payments/pk_1/cancel');
    expect(init.headers['Cancel-Reason']).toBe('webhook_cancellation');
    expect(JSON.parse(init.body)).toEqual({});

    await client.cancelPayment({ paymentKey: 'pk_1', cancelReason: 'webhook_cancellation' });
    const keys = fetchImpl.mock.calls.map(([, i]) => i.headers['Idempotency-Key']);
    expect(keys[0]).toBe(keys[1]);
  });

  it('sends a partial cancelAmount and derives the delta without canceledAmount', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(
        jsonResponse({ status: 'PARTIAL_CANCELED', amount: 5000, cancelableAmount: 4000 }),
      );
    const client = createTossClient({ secretKey, fetchImpl: fetchImpl as never });

    await expect(
      client.cancelPayment({
        paymentKey: 'pk_1',
        cancelReason: 'webhook_partial_cancel',
        cancelAmount: 1000,
      }),
    ).resolves.toEqual({ ok: true, status: 'PARTIAL_CANCELED', canceledAmount: 1000 });
    const [, init] = fetchImpl.mock.calls[0];
    expect(JSON.parse(init.body)).toEqual({ cancelAmount: 1000 });
  });

  it('maps a cancel refusal to rejected and a missing amount field to malformed', async () => {
    const refused = createTossClient({
      secretKey,
      fetchImpl: jest.fn().mockResolvedValue(jsonResponse({ message: '환불 불가' }, 400)) as never,
    });
    await expect(refused.cancelPayment({ paymentKey: 'pk', cancelReason: 'r' })).resolves.toEqual({
      ok: false,
      code: 'rejected',
      status: 400,
    });

    const malformed = createTossClient({
      secretKey,
      fetchImpl: jest.fn().mockResolvedValue(jsonResponse({ status: 'CANCELED' })) as never,
    });
    await expect(malformed.cancelPayment({ paymentKey: 'pk', cancelReason: 'r' })).resolves.toEqual(
      { ok: false, code: 'malformed_response' },
    );
  });

  it('issues a billing key from the auth redirect and keeps only the key', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(
        jsonResponse({ billingKey: 'bk_1', customerKey: 'lc-user=1', card: { number: '1234' } }),
      );
    const client = createTossClient({ secretKey, fetchImpl: fetchImpl as never });

    await expect(
      client.issueBillingKey({ authKey: 'auth_1', customerKey: 'lc-user=1' }),
    ).resolves.toEqual({ ok: true, billingKey: 'bk_1' });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.tosspayments.com/v1/billing/authorizations/issue');
    expect(JSON.parse(init.body)).toEqual({ authKey: 'auth_1', customerKey: 'lc-user=1' });
  });

  it('charges a billing key with an order-seeded idempotency key', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(jsonResponse({ status: 'DONE', paymentKey: 'pk_sub' }));
    const client = createTossClient({ secretKey, fetchImpl: fetchImpl as never });
    const charge = (orderId: string) =>
      client.chargeBillingKey({
        billingKey: 'bk/1',
        customerKey: 'lc-user=1',
        orderId,
        orderName: 'premium',
        amount: 9900,
      });

    await expect(charge('lc_s0_a')).resolves.toEqual({
      ok: true,
      status: 'DONE',
      paymentKey: 'pk_sub',
    });
    await charge('lc_s0_a');
    await charge('lc_s1_a');

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.tosspayments.com/v1/billing/bk%2F1');
    expect(JSON.parse(init.body)).toEqual({
      customerKey: 'lc-user=1',
      orderId: 'lc_s0_a',
      orderName: 'premium',
      amount: 9900,
    });
    const keys = fetchImpl.mock.calls.map(([, call]) => call.headers['Idempotency-Key']);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('maps a refused charge and a key-less issue response to stable codes', async () => {
    const refused = createTossClient({
      secretKey,
      fetchImpl: jest.fn().mockResolvedValue(jsonResponse({ message: '한도 초과' }, 400)) as never,
    });
    await expect(
      refused.chargeBillingKey({
        billingKey: 'bk',
        customerKey: 'c',
        orderId: 'o',
        orderName: 'n',
        amount: 1,
      }),
    ).resolves.toEqual({ ok: false, code: 'rejected', status: 400 });

    const keyless = createTossClient({
      secretKey,
      fetchImpl: jest.fn().mockResolvedValue(jsonResponse({ customerKey: 'c' })) as never,
    });
    await expect(keyless.issueBillingKey({ authKey: 'a', customerKey: 'c' })).resolves.toEqual({
      ok: false,
      code: 'malformed_response',
    });
  });

  it.each([500, 503, 409, 429])(
    'classifies HTTP %i as unavailable (outcome unknown), not a refusal',
    async (status) => {
      const client = createTossClient({
        secretKey,
        fetchImpl: jest.fn().mockResolvedValue(jsonResponse({ code: 'X' }, status)) as never,
      });
      await expect(
        client.chargeBillingKey({
          billingKey: 'bk',
          customerKey: 'c',
          orderId: 'o',
          orderName: 'n',
          amount: 1,
        }),
      ).resolves.toEqual({ ok: false, code: 'unavailable', status });
    },
  );

  it('treats only network, unavailable and malformed answers as uncertain', () => {
    const uncertain: TossFailureCode[] = ['network', 'unavailable', 'malformed_response'];
    const definite: TossFailureCode[] = ['rejected', 'not_found', 'unauthorized'];
    expect(uncertain.every(isUncertainFailure)).toBe(true);
    expect(definite.some(isUncertainFailure)).toBe(false);
  });
});
