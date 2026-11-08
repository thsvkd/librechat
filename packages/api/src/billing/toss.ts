import { idempotencyKey } from './ids';

/** Stable, machine-readable reasons a Toss call did not succeed. The HTTP layer maps these to
 *  client-safe codes; raw provider messages never cross this boundary. */
export type TossFailureCode =
  | 'not_found'
  | 'rejected'
  | 'unauthorized'
  | 'network'
  /** 5xx, 409 (in progress) or 429: Toss may or may not have acted, so retry the same request. */
  | 'unavailable'
  | 'malformed_response';

/** Failures that say nothing about whether Toss acted: retry with the same Idempotency-Key. */
export function isUncertainFailure(code: TossFailureCode): boolean {
  return code === 'network' || code === 'unavailable' || code === 'malformed_response';
}

/** Whether a rejected confirm means "this payment will never succeed" (fail the order) versus a
 *  state that could resolve on retry. `not_found` is terminal for confirm: Toss answers 404 when
 *  the paymentKey or orderId does not match a payable payment, so retrying cannot succeed. */
export function isTerminalRejection(code: TossFailureCode): boolean {
  return code === 'rejected' || code === 'not_found';
}

export type TossConfirmResult =
  | { ok: true; status: string; paymentKey: string }
  | { ok: false; code: TossFailureCode; status?: number };

export type TossGetResult =
  | { ok: true; status: string; amount: number; canceled: boolean }
  | { ok: false; code: TossFailureCode; status?: number };

export type TossOrderLookupResult =
  | { ok: true; status: string; paymentKey: string; totalAmount: number }
  | { ok: false; code: TossFailureCode; status?: number };

export type TossCancelResult =
  | { ok: true; status: string; canceledAmount: number }
  | { ok: false; code: TossFailureCode; status?: number };

export type TossIssueBillingKeyResult =
  | { ok: true; billingKey: string }
  | { ok: false; code: TossFailureCode; status?: number };

export interface TossClient {
  /** Server-side confirm of a payment-window payment with the amount the server stored. */
  confirmPayment(args: {
    paymentKey: string;
    orderId: string;
    amount: number;
  }): Promise<TossConfirmResult>;
  /** Direct lookup used by the webhook path and reconciliation; keyed by paymentKey. */
  getPayment(paymentKey: string): Promise<TossGetResult>;
  /** Lookup by merchant orderId, for an order whose browser never returned with a paymentKey.
   *  An authenticated-but-unconfirmed payment answers `IN_PROGRESS`; an unknown one `not_found`. */
  getPaymentByOrderId(orderId: string): Promise<TossOrderLookupResult>;
  /** Full or partial cancellation of a confirmed payment. The cancel reason is sent in the
   *  Toss-mandated `Cancel-Reason` header as a URL-encoded safe code, never free text. */
  cancelPayment(args: {
    paymentKey: string;
    cancelReason: string;
    cancelAmount?: number;
  }): Promise<TossCancelResult>;
  /** Exchanges the `authKey` from the billing-auth redirect for a reusable billing key. */
  issueBillingKey(args: {
    authKey: string;
    customerKey: string;
  }): Promise<TossIssueBillingKeyResult>;
  /** Charges a stored billing key; the Idempotency-Key is seeded by `orderId`, so retrying the
   *  same order replays Toss's first answer instead of charging twice. */
  chargeBillingKey(args: {
    billingKey: string;
    customerKey: string;
    orderId: string;
    orderName: string;
    amount: number;
  }): Promise<TossConfirmResult>;
}

const TOSS_BASE = 'https://api.tosspayments.com';

/** Only the fields this module reads; unknown Toss fields are ignored, never retained. */
interface TossPaymentResponse {
  status?: unknown;
  paymentKey?: unknown;
  orderId?: unknown;
  amount?: unknown;
  totalAmount?: unknown;
  canceledAmount?: unknown;
  cancelableAmount?: unknown;
  canceledAt?: unknown;
  billingKey?: unknown;
}

function asPaymentResponse(body: unknown): TossPaymentResponse | null {
  if (typeof body !== 'object' || body === null) {
    return null;
  }
  return body as TossPaymentResponse;
}

/**
 * fetch-based Toss Payments V2 client. Authenticates with the secret key as
 * `Basic base64(sk_:)` per request; every POST carries a deterministic UUIDv4
 * `Idempotency-Key` derived from paymentKey+orderId so a retried confirm is safe.
 * Provider error bodies are reduced to a status + stable code; nothing from the
 * response is retained, keeping secret-key-scoped payloads out of logs and clients.
 */
export function createTossClient(deps: {
  secretKey: string;
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  base?: string;
  timeoutMs?: number;
}): TossClient {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const base = deps.base ?? TOSS_BASE;
  const timeoutMs = deps.timeoutMs ?? 10_000;
  const auth = `Basic ${Buffer.from(`${deps.secretKey}:`).toString('base64')}`;

  async function request(
    path: string,
    init: {
      method: 'GET' | 'POST';
      body?: unknown;
      idempotencySeed?: string;
      extraHeaders?: Record<string, string>;
    },
  ): Promise<{ ok: true; json: unknown } | { ok: false; code: TossFailureCode; status?: number }> {
    let response: Response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method: init.method,
        headers: {
          Authorization: auth,
          ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(init.idempotencySeed
            ? { 'Idempotency-Key': idempotencyKey(init.idempotencySeed) }
            : {}),
          ...(init.extraHeaders ?? {}),
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return { ok: false, code: 'network' };
    }

    if (response.status === 401 || response.status === 403) {
      return { ok: false, code: 'unauthorized', status: response.status };
    }
    if (response.status === 404) {
      return { ok: false, code: 'not_found', status: 404 };
    }

    let json: unknown = null;
    try {
      json = await response.json();
    } catch {
      json = null;
    }

    if (response.status >= 500 || response.status === 409 || response.status === 429) {
      return { ok: false, code: 'unavailable', status: response.status };
    }
    if (!response.ok) {
      return { ok: false, code: 'rejected', status: response.status };
    }
    if (asPaymentResponse(json) === null) {
      return { ok: false, code: 'malformed_response' };
    }
    return { ok: true, json };
  }

  return {
    async confirmPayment({ paymentKey, orderId, amount }) {
      const result = await request('/v1/payments/confirm', {
        method: 'POST',
        body: { paymentKey, orderId, amount },
        idempotencySeed: `confirm:${paymentKey}:${orderId}`,
      });
      if (!result.ok) {
        return result;
      }
      const payment = asPaymentResponse(result.json);
      const status = typeof payment?.status === 'string' ? payment.status : '';
      if (!status) {
        return { ok: false, code: 'malformed_response' };
      }
      return {
        ok: true,
        status,
        paymentKey: typeof payment?.paymentKey === 'string' ? payment.paymentKey : paymentKey,
      };
    },

    async getPayment(paymentKey) {
      /* The lookup endpoint is keyed by paymentKey; callers (webhook path) always have it from
         the event payload or the order row. OrderId→paymentKey resolution stays in the order
         row, so no extra list endpoint and no unfiltered search. */
      const result = await request(`/v1/payments/${encodeURIComponent(paymentKey)}`, {
        method: 'GET',
      });
      if (!result.ok) {
        return result;
      }
      const payment = asPaymentResponse(result.json);
      const status = typeof payment?.status === 'string' ? payment.status : '';
      if (!status || typeof payment?.amount !== 'number') {
        return { ok: false, code: 'malformed_response' };
      }
      return {
        ok: true,
        status,
        amount: payment.amount,
        canceled: typeof payment?.canceledAt === 'string' || status === 'CANCELED',
      };
    },

    async getPaymentByOrderId(orderId) {
      const result = await request(`/v1/payments/orders/${encodeURIComponent(orderId)}`, {
        method: 'GET',
      });
      if (!result.ok) {
        return result;
      }
      const payment = asPaymentResponse(result.json);
      const status = typeof payment?.status === 'string' ? payment.status : '';
      if (
        !status ||
        typeof payment?.paymentKey !== 'string' ||
        typeof payment.totalAmount !== 'number'
      ) {
        return { ok: false, code: 'malformed_response' };
      }
      return { ok: true, status, paymentKey: payment.paymentKey, totalAmount: payment.totalAmount };
    },

    async cancelPayment({ paymentKey, cancelReason, cancelAmount }) {
      /* The deterministic seed makes a retried cancel collapse into one upstream cancellation;
         Toss answers REJECT on the second attempt, which the caller treats as already-canceled. */
      const result = await request(`/v1/payments/${encodeURIComponent(paymentKey)}/cancel`, {
        method: 'POST',
        body: cancelAmount != null ? { cancelAmount } : {},
        idempotencySeed: `cancel:${paymentKey}:${cancelAmount ?? 'full'}:${cancelReason}`,
        extraHeaders: { 'Cancel-Reason': encodeURIComponent(cancelReason) },
      });
      if (!result.ok) {
        return result;
      }
      const payment = asPaymentResponse(result.json);
      const status = typeof payment?.status === 'string' ? payment.status : '';
      if (!status) {
        return { ok: false, code: 'malformed_response' };
      }
      /* V2 exposes `canceledAmount`; older payloads only total the payment and what remains
         cancelable, so derive the delta from those when absent. */
      let canceledAmount = NaN;
      if (typeof payment?.canceledAmount === 'number') {
        canceledAmount = payment.canceledAmount;
      } else if (
        typeof payment?.amount === 'number' &&
        typeof payment?.cancelableAmount === 'number'
      ) {
        canceledAmount = payment.amount - payment.cancelableAmount;
      }
      if (isNaN(canceledAmount)) {
        return { ok: false, code: 'malformed_response' };
      }
      return { ok: true, status, canceledAmount };
    },

    async issueBillingKey({ authKey, customerKey }) {
      const result = await request('/v1/billing/authorizations/issue', {
        method: 'POST',
        body: { authKey, customerKey },
        idempotencySeed: `billing-issue:${authKey}`,
      });
      if (!result.ok) {
        return result;
      }
      const billingKey = asPaymentResponse(result.json)?.billingKey;
      if (typeof billingKey !== 'string' || billingKey.length === 0) {
        return { ok: false, code: 'malformed_response' };
      }
      return { ok: true, billingKey };
    },

    async chargeBillingKey({ billingKey, customerKey, orderId, orderName, amount }) {
      const result = await request(`/v1/billing/${encodeURIComponent(billingKey)}`, {
        method: 'POST',
        body: { customerKey, orderId, orderName, amount },
        idempotencySeed: `billing-charge:${orderId}`,
      });
      if (!result.ok) {
        return result;
      }
      const payment = asPaymentResponse(result.json);
      const status = typeof payment?.status === 'string' ? payment.status : '';
      if (!status || typeof payment?.paymentKey !== 'string') {
        return { ok: false, code: 'malformed_response' };
      }
      return { ok: true, status, paymentKey: payment.paymentKey };
    },
  };
}
