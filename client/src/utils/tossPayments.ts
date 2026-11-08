/** Minimal surface of the Toss Payments JS SDK (loaded from js.tosspayments.com) used by the
 *  top-up flow. Typed here rather than depending on `@tosspayments/payment-sdk` because the
 *  script is loaded at payment time, keeping the bundle free of a library that most deployments
 *  never run. */
export interface TossPaymentRequest {
  method: 'CARD' | 'VIRTUAL_ACCOUNT' | 'TRANSFER' | 'KAKAO_PAY' | (string & {});
  amount: number;
  orderId: string;
  orderName: string;
  customerName?: string;
  successUrl: string;
  failUrl: string;
}

/** Card registration for recurring billing; Toss redirects to `successUrl` with `authKey` and
 *  `customerKey`, which the server exchanges for a billing key. */
export interface TossBillingAuthRequest {
  method: 'CARD';
  successUrl: string;
  failUrl: string;
}

/** What v2 `payment().requestPayment` takes: the amount is an object, unlike the v1 SDK. */
interface TossV2PaymentRequest extends Omit<TossPaymentRequest, 'amount'> {
  amount: { currency: 'KRW'; value: number };
  windowTarget: 'self' | 'iframe';
}

type TossBillingAuthRequestWithTarget = TossBillingAuthRequest & { windowTarget: 'self' };

/** The v2 standard SDK keeps every payment method on `payment({ customerKey })`; the object
 *  `TossPayments(clientKey)` returns has no `requestPayment` of its own. */
interface TossPaymentsClient {
  payment: (options: { customerKey: string }) => {
    requestPayment: (request: TossV2PaymentRequest) => Promise<void>;
    requestBillingAuth: (request: TossBillingAuthRequestWithTarget) => Promise<void>;
  };
}

export interface TossPaymentsGlobal {
  /** Customer key for a buyer with no account-bound key (the SDK's own constant). */
  ANONYMOUS?: string;
  /** The SDK entry the payment-window flow uses. */
  (clientKey: string): TossPaymentsClient | Promise<TossPaymentsClient>;
}

declare global {
  interface Window {
    TossPayments?: TossPaymentsGlobal;
  }
}

const SDK_SRC = 'https://js.tosspayments.com/v2/standard';

let sdkPromise: Promise<void> | null = null;

/**
 * Loads the Toss SDK script once per page and resolves when `window.TossPayments` is callable.
 * A failed load rejects, and the promise resets so a later attempt can retry after a network blip.
 */
export function loadTossSdk(): Promise<void> {
  if (typeof window !== 'undefined' && typeof window.TossPayments === 'function') {
    return Promise.resolve();
  }
  if (sdkPromise) {
    return sdkPromise;
  }
  sdkPromise = new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src^="${SDK_SRC}"]`);
    const script = existing ?? document.createElement('script');
    const onLoad = () => {
      if (typeof window.TossPayments === 'function') {
        resolve();
      } else {
        reject(new Error('Toss SDK loaded without TossPayments'));
      }
    };
    script.addEventListener('load', onLoad, { once: true });
    script.addEventListener('error', () => reject(new Error('Toss SDK failed to load')), {
      once: true,
    });
    if (!existing) {
      script.src = SDK_SRC;
      script.async = true;
      document.head.appendChild(script);
    }
  }).finally(() => {
    /* Keep the resolved promise cached; reset only on failure so retries are possible. */
  });
  sdkPromise.catch(() => {
    sdkPromise = null;
  });
  return sdkPromise;
}

/** Where Toss redirects the browser after its window; the BillingRedirect pages own that half.
 *  `path` is relative to `/billing/` (e.g. `success`, `fail`, `subscribe/success`).
 *  `returnOrigin` (`billing.returnOrigin`) replaces the page's own origin when set. */
export function billingRedirectUrl(path: string, returnOrigin?: string): string {
  const base = (import.meta.env.BASE_URL ?? '/').replace(/\/$/, '');
  return `${returnOrigin ?? window.location.origin}${base}/billing/${path}`;
}

/** Opens the Toss payment window for an order the server already created. */
export async function requestTossPayment(args: {
  clientKey: string;
  request: TossPaymentRequest;
}): Promise<void> {
  await loadTossSdk();
  const sdk = window.TossPayments as TossPaymentsGlobal;
  const tossPayments = await sdk(args.clientKey);
  /* `self` hands the whole page to Toss and back to successUrl/failUrl, as TopUpDialog expects.
     The default iframe overlay would open inside our focus-trapped dialogs, which pull focus
     back out of it. */
  await tossPayments.payment({ customerKey: sdk.ANONYMOUS ?? '@@ANONYMOUS' }).requestPayment({
    ...args.request,
    amount: { currency: 'KRW', value: args.request.amount },
    windowTarget: 'self',
  });
}

/** Opens the Toss card-registration window for a subscription (v2 standard SDK). */
export async function requestTossBillingAuth(args: {
  clientKey: string;
  customerKey: string;
  request: TossBillingAuthRequest;
}): Promise<void> {
  await loadTossSdk();
  const sdk = window.TossPayments as TossPaymentsGlobal;
  const tossPayments = await sdk(args.clientKey);
  if (typeof tossPayments.payment !== 'function') {
    throw new Error('Toss SDK does not support billing auth');
  }
  await tossPayments
    .payment({ customerKey: args.customerKey })
    .requestBillingAuth({ ...args.request, windowTarget: 'self' });
}

/** Reads the payment result query parameters Toss redirects `successUrl`/`failUrl` with. */
export function readTossRedirect(search: string): {
  paymentKey?: string;
  orderId?: string;
  amount?: number;
  code?: string;
  message?: string;
} {
  const params = new URLSearchParams(search);
  const rawAmount = params.get('amount');
  const amount = rawAmount != null ? Number(rawAmount) : NaN;
  return {
    paymentKey: params.get('paymentKey') ?? undefined,
    orderId: params.get('orderId') ?? undefined,
    amount: Number.isFinite(amount) ? amount : undefined,
    code: params.get('code') ?? undefined,
    message: params.get('message') ?? undefined,
  };
}
