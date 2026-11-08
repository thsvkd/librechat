import { useState } from 'react';
import { cn, disabledFillClasses } from '@librechat/client';
import {
  OGDialog,
  OGDialogContent,
  OGDialogDescription,
  OGDialogHeader,
  OGDialogTitle,
  Spinner,
} from '@librechat/client';
import type { TBillingPlan } from 'librechat-data-provider';
import type { RefObject } from 'react';
import type { TranslationKeys } from '~/hooks';
import {
  useGetStartupConfig,
  useCreateBillingOrderMutation,
  useGetBillingSubscriptionQuery,
} from '~/data-provider';
import { billingRedirectUrl, requestTossPayment } from '~/utils/tossPayments';
import { useAuthContext, useLocalize } from '~/hooks';
import useReconcile from './useReconcile';

const krw = new Intl.NumberFormat('ko-KR', {
  style: 'currency',
  currency: 'KRW',
  maximumFractionDigits: 0,
});

const credits = new Intl.NumberFormat('ko-KR');

type PaymentState = 'idle' | 'starting' | 'paying';

/**
 * Buys a configured credit plan with Toss Payments: the server creates the order (it owns the
 * price), the SDK opens the payment window, and Toss redirects the browser to `/billing/success`
 * where confirm grants the credits. Opening the window is a full page hand-off, so this dialog
 * simply waits for the redirect. A browser that never returned is settled by the reconcile call
 * each time the dialog opens (and once per app mount).
 */
export default function TopUpDialog({
  open,
  onOpenChange,
  triggerRef,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The control that opened the dialog; focus returns to it when the dialog closes. */
  triggerRef?: RefObject<HTMLElement | null>;
}) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const { data: startupConfig } = useGetStartupConfig();
  const createOrder = useCreateBillingOrderMutation();
  useReconcile(open);
  const subscriptionQuery = useGetBillingSubscriptionQuery({
    enabled: open && startupConfig?.billing?.subscriptions === true,
  });
  /* Renewals reset the balance to the plan amount, so bought credits do not carry over. */
  const subscribed =
    subscriptionQuery.data?.subscription != null &&
    subscriptionQuery.data.subscription.status !== 'canceled';

  const [state, setState] = useState<PaymentState>('idle');
  const [errorCode, setErrorCode] = useState<TranslationKeys | null>(null);

  const billing = startupConfig?.billing;
  /* With recurring billing on, subscription plans renew through the Subscription panel instead. */
  const plans: TBillingPlan[] = (billing?.plans ?? []).filter(
    (plan) => !billing?.subscriptions || plan.kind === 'topup',
  );

  const close = () => {
    setState('idle');
    setErrorCode(null);
    onOpenChange(false);
  };

  const pay = async (plan: TBillingPlan) => {
    setState('starting');
    setErrorCode(null);
    try {
      const order = await createOrder.mutateAsync({ planId: plan.planId });
      setState('paying');
      await requestTossPayment({
        clientKey: billing?.clientKey ?? '',
        request: {
          method: 'CARD',
          amount: order.amountKrw,
          orderId: order.orderId,
          orderName: localize(
            plan.kind === 'subscription'
              ? 'com_ui_billing_plan_premium'
              : 'com_ui_billing_plan_topup',
          ),
          ...(user?.username ? { customerName: user.username } : {}),
          successUrl: billingRedirectUrl('success', billing?.returnOrigin),
          failUrl: billingRedirectUrl('fail', billing?.returnOrigin),
        },
      });
      /* requestPayment navigates away on success; reaching here means the window closed without
         a redirect (e.g. the user dismissed it), so return to idle and let them retry. */
      setState('idle');
    } catch (error) {
      console.error('[billing] Payment request failed', error);
      setState('idle');
      setErrorCode('com_ui_billing_payment_failed');
    }
  };

  return (
    <OGDialog
      open={open}
      triggerRef={triggerRef}
      onOpenChange={(next) => (next ? onOpenChange(true) : close())}
    >
      <OGDialogContent className="w-11/12 max-w-md">
        <OGDialogHeader>
          <OGDialogTitle>{localize('com_ui_billing_top_up')}</OGDialogTitle>
          <OGDialogDescription>{localize('com_ui_billing_top_up_description')}</OGDialogDescription>
        </OGDialogHeader>

        {subscribed && (
          <p className="text-text-secondary text-sm" role="note">
            {localize('com_ui_billing_top_up_subscriber_notice')}
          </p>
        )}

        {errorCode != null && (
          <p className="text-text-destructive text-sm" role="alert">
            {localize(errorCode)}
          </p>
        )}

        <div className="flex flex-col gap-2">
          {plans.map((plan) => (
            <button
              key={plan.planId}
              type="button"
              disabled={state !== 'idle'}
              onClick={() => pay(plan)}
              className={cn(
                'border-border-light hover:border-border-medium focus-visible:ring-focus-control',
                'flex w-full items-center justify-between rounded-lg border px-4 py-3 text-start transition-colors disabled:opacity-60',
                disabledFillClasses,
              )}
            >
              <span className="flex flex-col">
                <span className="text-text-primary text-sm font-medium">
                  {localize(
                    plan.kind === 'subscription'
                      ? 'com_ui_billing_plan_premium'
                      : 'com_ui_billing_plan_topup',
                  )}
                </span>
                <span className="text-text-secondary text-xs">
                  {localize('com_ui_billing_plan_credits', { 0: credits.format(plan.credits) })}
                </span>
              </span>
              <span className="text-text-primary text-sm font-semibold">
                {krw.format(plan.amountKrw)}
              </span>
            </button>
          ))}
          {plans.length === 0 && (
            <p className="text-text-secondary text-sm">{localize('com_ui_billing_no_plans')}</p>
          )}
        </div>

        {state !== 'idle' && (
          <p className="text-text-secondary flex items-center gap-2 text-xs" aria-live="polite">
            <Spinner className="icon-xs" />
            {localize('com_ui_billing_opening_window')}
          </p>
        )}
      </OGDialogContent>
    </OGDialog>
  );
}
