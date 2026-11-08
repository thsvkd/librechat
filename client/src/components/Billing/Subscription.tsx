import { useId, useState } from 'react';
import { Button, Skeleton, Spinner } from '@librechat/client';
import type { TBillingPlan, TBillingSubscription } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import {
  useGetStartupConfig,
  useGetBillingSubscriptionQuery,
  useCancelBillingSubscriptionMutation,
} from '~/data-provider';
import { billingRedirectUrl, requestTossBillingAuth } from '~/utils/tossPayments';
import { useLocalize } from '~/hooks';

const krw = new Intl.NumberFormat('ko-KR', {
  style: 'currency',
  currency: 'KRW',
  maximumFractionDigits: 0,
});
const credits = new Intl.NumberFormat('ko-KR');
const formatDate = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString() : '');

function statusText(
  subscription: TBillingSubscription,
  localize: ReturnType<typeof useLocalize>,
): string {
  if (subscription.status === 'past_due') {
    return localize('com_ui_billing_subscription_past_due', {
      0: formatDate(subscription.graceUntil),
    });
  }
  if (subscription.status === 'canceled') {
    return localize('com_ui_billing_subscription_canceled');
  }
  if (subscription.pending) {
    return localize('com_ui_billing_subscription_pending');
  }
  return localize('com_ui_billing_subscription_active', { 0: formatDate(subscription.periodEnd) });
}

const cancelErrorKeys: Record<string, TranslationKeys> = {
  renewal_in_progress: 'com_ui_billing_subscription_cancel_busy',
  subscription_pending: 'com_ui_billing_subscription_error_pending',
};

/**
 * Recurring card subscription for the settings billing section: the plan list when the user has
 * no live subscription, otherwise its status and a cancel action. Subscribing opens the Toss
 * card-registration window, which redirects to `/billing/subscribe/success`; that page starts
 * the subscription and charges the first period, so this panel only hands off.
 */
export default function Subscription() {
  const localize = useLocalize();
  const { data: startupConfig } = useGetStartupConfig();
  const subscriptionQuery = useGetBillingSubscriptionQuery();
  const cancelSubscription = useCancelBillingSubscriptionMutation();
  const [opening, setOpening] = useState(false);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [errorKey, setErrorKey] = useState<TranslationKeys | null>(null);
  const resetNoticeId = useId();

  const billing = startupConfig?.billing;
  const plans: TBillingPlan[] = (billing?.plans ?? []).filter(
    (plan) => plan.kind === 'subscription',
  );

  if (subscriptionQuery.isLoading) {
    return (
      <div className="space-y-2" aria-busy="true" data-testid="subscription-loading">
        <Skeleton className="h-4 w-1/2" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    );
  }
  if (subscriptionQuery.isError || !subscriptionQuery.data) {
    return (
      <p className="text-text-destructive text-sm" role="alert">
        {localize('com_ui_billing_subscription_load_failed')}
      </p>
    );
  }

  const { subscription, customerKey } = subscriptionQuery.data;
  const live = subscription != null && subscription.status !== 'canceled';
  /* A pending first charge may already be captured; canceling would drop the key it settles on. */
  const cancellable = live && !subscription.pending;

  const subscribe = async (plan: TBillingPlan) => {
    setOpening(true);
    setErrorKey(null);
    try {
      await requestTossBillingAuth({
        clientKey: billing?.clientKey ?? '',
        customerKey,
        request: {
          method: 'CARD',
          successUrl: `${billingRedirectUrl('subscribe/success', billing?.returnOrigin)}?planId=${encodeURIComponent(plan.planId)}`,
          failUrl: billingRedirectUrl('fail', billing?.returnOrigin),
        },
      });
    } catch (error) {
      console.error('[billing] Billing auth request failed', error);
      setErrorKey('com_ui_billing_subscription_start_failed');
    } finally {
      /* A successful hand-off navigates away; reaching here means the window was dismissed. */
      setOpening(false);
    }
  };

  const cancel = () => {
    setErrorKey(null);
    cancelSubscription.mutate(undefined, {
      onSuccess: () => setConfirmingCancel(false),
      onError: (error) => {
        const code = (error as { response?: { data?: { code?: string } } })?.response?.data?.code;
        setErrorKey(cancelErrorKeys[code ?? ''] ?? 'com_ui_billing_subscription_cancel_failed');
      },
    });
  };

  return (
    <div className="flex flex-col gap-3">
      {subscription != null && (
        <p className="text-text-secondary text-sm" aria-live="polite">
          {statusText(subscription, localize)}
        </p>
      )}

      {errorKey != null && (
        <p className="text-text-destructive text-sm" role="alert">
          {localize(errorKey)}
        </p>
      )}

      {cancellable && !confirmingCancel && (
        <Button
          size="sm"
          variant="outline"
          className="justify-self-start"
          onClick={() => setConfirmingCancel(true)}
        >
          {localize('com_ui_billing_subscription_cancel')}
        </Button>
      )}

      {cancellable && confirmingCancel && (
        <div role="group" aria-label={localize('com_ui_billing_subscription_cancel')}>
          <p className="text-text-primary mb-2 text-sm">
            {localize('com_ui_billing_subscription_cancel_confirm')}
          </p>
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="destructive"
              disabled={cancelSubscription.isLoading}
              onClick={cancel}
            >
              {cancelSubscription.isLoading && <Spinner className="icon-xs" />}
              {localize('com_ui_billing_subscription_cancel')}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirmingCancel(false)}>
              {localize('com_ui_billing_subscription_keep')}
            </Button>
          </div>
        </div>
      )}

      {!live && plans.length === 0 && (
        <p className="text-text-secondary text-sm">{localize('com_ui_billing_no_plans')}</p>
      )}

      {!live && plans.length > 0 && (
        <p className="text-text-secondary text-xs" id={resetNoticeId}>
          {localize('com_ui_billing_subscription_reset_notice')}
        </p>
      )}

      {!live && plans.length > 0 && (
        <ul className="flex flex-col gap-2">
          {plans.map((plan) => (
            <li
              key={plan.planId}
              className="border-border-light flex items-center justify-between gap-3 rounded-lg border px-4 py-3"
            >
              <span className="flex flex-col">
                <span className="text-text-primary text-sm font-medium">
                  {localize('com_ui_billing_plan_premium')} · {krw.format(plan.amountKrw)}
                </span>
                <span className="text-text-secondary text-xs">
                  {localize('com_ui_billing_subscription_per_period', {
                    0: credits.format(plan.credits),
                    1: plan.periodDays ?? '',
                  })}
                </span>
              </span>
              <Button
                size="sm"
                disabled={opening}
                aria-describedby={resetNoticeId}
                onClick={() => subscribe(plan)}
              >
                {localize('com_ui_billing_subscribe')}
              </Button>
            </li>
          ))}
        </ul>
      )}

      {opening && (
        <p className="text-text-secondary flex items-center gap-2 text-xs" aria-live="polite">
          <Spinner className="icon-xs" />
          {localize('com_ui_billing_subscription_opening')}
        </p>
      )}
    </div>
  );
}
