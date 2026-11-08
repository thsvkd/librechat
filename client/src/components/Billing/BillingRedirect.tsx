import { useEffect, useRef, useState } from 'react';
import { QueryKeys } from 'librechat-data-provider';
import { Button, Spinner } from '@librechat/client';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useConfirmBillingPaymentMutation } from '~/data-provider';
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
