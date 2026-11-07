import { idempotencyKey } from './ids';

/** Stable, machine-readable reasons a Toss call did not succeed. The HTTP layer maps these to
 *  client-safe codes; raw provider messages never cross this boundary. */
export type TossFailureCode =
  | 'not_found'
  | 'rejected'
  | 'unauthorized'
  | 'network'
  | 'malformed_response';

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

export interface TossClient {
  /** Server-side confirm of a payment-window payment with the amount the server stored. */
  confirmPayment(args: {
    paymentKey: string;
    orderId: string;
    amount: number;
  }): Promise<TossConfirmResult>;
  /** Direct lookup used by the webhook path and reconciliation. */
  getPayment(orderId: string): Promise<TossGetResult>;
}

const TOSS_BASE = 'https://api.tosspayments.com';

interface TossPaymentResponse {
  status?: unknown;
  paymentKey?: unknown;
  orderId?: unknown;
  amount?: unknown;
  canceledAt?: unknown;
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
    init: { method: 'GET' | 'POST'; body?: unknown; idempotencySeed?: string },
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

    async getPayment(orderId) {
      /* The lookup endpoint is keyed by paymentKey; callers (webhook path) always have it from
         the event payload. OrderId→paymentKey resolution stays in the order row, so no extra
         list endpoint and no unfiltered search. */
      const result = await request(`/v1/payments/${encodeURIComponent(orderId)}`, {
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
  };
}
