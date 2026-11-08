import { useEffect, useRef, useState } from 'react';
import { QueryKeys } from 'librechat-data-provider';
import { Button, Spinner } from '@librechat/client';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import type { TranslationKeys } from '~/hooks';
import {
  useConfirmBillingPaymentMutation,
  useStartBillingSubscriptionMutation,
} from '~/data-provider';
import { readTossRedirect } from '~/utils/tossPayments';
import { useLocalize } from '~/hooks';

type Phase = 'confirming' | 'done' | 'failed';

/**
 * Toss redirects here after the payment window (`/billing/success`). The confirm call is the
 * sole grant trigger; it is idempotent, so a remount or replay lands on `already_credited`.
 * A failure here does not lose the payment: the server webhook recovers the grant, so the
 * page says "credits may take a moment" rather than "your money is gone".
 */
export function BillingSuccess() {
  const localize = useLocalize();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [params] = useSearchParams();
  const confirmPayment = useConfirmBillingPaymentMutation();
  const [phase, setPhase] = useState<Phase>('confirming');
  const started = useRef(false);

  useEffect(() => {
    if (started.current) {
      return;
    }
    started.current = true;
    const { paymentKey, orderId } = readTossRedirect(`?${params.toString()}`);
    if (!paymentKey || !orderId) {
      setPhase('failed');
      return;
    }
    confirmPayment
      .mutateAsync({ paymentKey, orderId })
      .then(() => {
        queryClient.invalidateQueries({ queryKey: [QueryKeys.balance] });
        queryClient.invalidateQueries({ queryKey: [QueryKeys.billingOrders] });
        setPhase('done');
      })
      .catch((error: unknown) => {
        console.error('[billing] Confirm failed', error);
        setPhase('failed');
      });
  }, [params, confirmPayment, queryClient]);

  return (
    <main className="bg-surface-primary flex min-h-screen items-center justify-center px-4">
      <div className="border-border-light bg-surface-primary flex w-full max-w-sm flex-col items-center gap-4 rounded-xl border p-8 text-center shadow-lg">
        {phase === 'confirming' && (
          <>
            <Spinner className="icon-md" />
            <p className="text-text-secondary text-sm">{localize('com_ui_billing_confirming')}</p>
          </>
        )}
        {phase === 'done' && (
          <>
            <span aria-hidden="true" className="text-3xl">
              ✅
            </span>
            <h1 className="text-text-primary text-lg font-semibold">
              {localize('com_ui_billing_success')}
            </h1>
            <p className="text-text-secondary text-sm">{localize('com_ui_billing_success_body')}</p>
            <Button onClick={() => navigate('/c/new', { replace: true })}>
              {localize('com_ui_billing_back_to_chat')}
            </Button>
          </>
        )}
        {phase === 'failed' && (
          <>
            <h1 className="text-text-primary text-lg font-semibold">
              {localize('com_ui_billing_confirm_failed_title')}
            </h1>
            <p className="text-text-secondary text-sm">
              {localize('com_ui_billing_confirm_failed_body')}
            </p>
            <Button variant="ghost" onClick={() => navigate('/c/new', { replace: true })}>
              {localize('com_ui_billing_back_to_chat')}
            </Button>
          </>
        )}
      </div>
    </main>
  );
}

/** Stable server codes for a refused subscription start, mapped to actionable copy. */
const subscribeErrorKeys: Record<string, TranslationKeys> = {
  already_subscribed: 'com_ui_billing_subscription_error_already',
  charge_rejected: 'com_ui_billing_subscription_error_charge',
  billing_auth_rejected: 'com_ui_billing_subscription_error_auth',
  toss_unavailable: 'com_ui_billing_subscription_error_unavailable',
  subscription_pending: 'com_ui_billing_subscription_error_pending',
  auth_key_reused: 'com_ui_billing_subscription_error_reused',
};

function subscribeErrorKey(error: unknown): TranslationKeys {
  const code = (error as { response?: { data?: { code?: unknown } } })?.response?.data?.code;
  return (
    (typeof code === 'string' ? subscribeErrorKeys[code] : undefined) ??
    'com_ui_billing_subscription_error_generic'
  );
}

/**
 * Toss redirects here after card registration (`/billing/subscribe/success`) with `authKey` and
 * `customerKey`; `planId` rides on the successUrl. The server issues the billing key, charges the
 * first period and resets the credits; a refusal shows the mapped reason, never provider text.
 */
export function BillingSubscribeSuccess() {
  const localize = useLocalize();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const startSubscription = useStartBillingSubscriptionMutation();
  const [phase, setPhase] = useState<Phase>('confirming');
  const [errorKey, setErrorKey] = useState<TranslationKeys>(
    'com_ui_billing_subscription_error_generic',
  );
  const started = useRef(false);

  useEffect(() => {
    if (started.current) {
      return;
    }
    started.current = true;
    const planId = params.get('planId');
    const authKey = params.get('authKey');
    const customerKey = params.get('customerKey');
    /* The keys are single-use secrets; drop them from the address bar and history first. */
    navigate('/billing/subscribe/success', { replace: true });
    if (!planId || !authKey || !customerKey) {
      setPhase('failed');
      return;
    }
    startSubscription
      .mutateAsync({ planId, authKey, customerKey })
      .then(() => setPhase('done'))
      .catch((error: unknown) => {
        setErrorKey(subscribeErrorKey(error));
        setPhase('failed');
      });
  }, [params, navigate, startSubscription]);

  return (
    <main className="bg-surface-primary flex min-h-screen items-center justify-center px-4">
      <div className="border-border-light bg-surface-primary flex w-full max-w-sm flex-col items-center gap-4 rounded-xl border p-8 text-center shadow-lg">
        {phase === 'confirming' && (
          <>
            <Spinner className="icon-md" />
            <p className="text-text-secondary text-sm" aria-live="polite">
              {localize('com_ui_billing_subscription_starting')}
            </p>
          </>
        )}
        {phase === 'done' && (
          <>
            <h1 className="text-text-primary text-lg font-semibold">
              {localize('com_ui_billing_subscription_success')}
            </h1>
            <p className="text-text-secondary text-sm">
              {localize('com_ui_billing_subscription_success_body')}
            </p>
            <Button onClick={() => navigate('/c/new', { replace: true })}>
              {localize('com_ui_billing_back_to_chat')}
            </Button>
          </>
        )}
        {phase === 'failed' && (
          <>
            <h1 className="text-text-primary text-lg font-semibold">
              {localize('com_ui_billing_subscription_failed_title')}
            </h1>
            <p className="text-text-secondary text-sm" role="alert">
              {localize(errorKey)}
            </p>
            <Button variant="ghost" onClick={() => navigate('/c/new', { replace: true })}>
              {localize('com_ui_billing_back_to_chat')}
            </Button>
          </>
        )}
      </div>
    </main>
  );
}

/** Toss redirects here when the payment window itself failed (`/billing/fail`). No money moved,
 *  so this page only explains and offers a way back. */
export function BillingFail() {
  const localize = useLocalize();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const { message } = readTossRedirect(`?${params.toString()}`);

  return (
    <main className="bg-surface-primary flex min-h-screen items-center justify-center px-4">
      <div className="border-border-light bg-surface-primary flex w-full max-w-sm flex-col items-center gap-4 rounded-xl border p-8 text-center shadow-lg">
        <h1 className="text-text-primary text-lg font-semibold">
          {localize('com_ui_billing_payment_cancelled')}
        </h1>
        <p className="text-text-secondary text-sm">
          {message != null && message.length <= 200
            ? message
            : localize('com_ui_billing_payment_cancelled_body')}
        </p>
        <Button variant="ghost" onClick={() => navigate('/c/new', { replace: true })}>
          {localize('com_ui_billing_back_to_chat')}
        </Button>
      </div>
    </main>
  );
}
