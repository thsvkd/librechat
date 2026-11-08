import { useEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import { useToastContext } from '@librechat/client';
import { useReconcileBillingMutation } from '~/data-provider';
import { useLocalize } from '~/hooks';

/**
 * Settles the caller's top-ups whose browser never came back to `/billing/success` (so confirm
 * never ran) each time `active` turns true. Quiet on failure: the next mount or dialog open
 * retries, and the server call is idempotent.
 */
export default function useReconcile(active: boolean) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { mutate } = useReconcileBillingMutation();
  /* showToast changes identity every render; the effect must fire on `active` alone. */
  const notifyRef = useRef(() => undefined as void);

  useEffect(() => {
    notifyRef.current = () =>
      showToast({ message: localize('com_ui_billing_success'), status: 'success' });
  });

  useEffect(() => {
    if (!active) {
      return;
    }
    mutate(undefined, {
      onSuccess: (data) => {
        if (data.credited > 0) {
          notifyRef.current();
        }
      },
    });
  }, [active, mutate]);
}

const BILLING_PAGE = /^\/billing(\/|$)/;

/**
 * App-shell trigger: reconciles once per mount, but not on a `/billing/*` page, which owns its
 * own confirm (a reconcile racing it on the same Idempotency-Key makes one of them answer 409).
 * Leaving a billing page for the app counts as the mount, so a user who lands back is healed.
 */
export function BillingReconcile() {
  const { pathname } = useLocation();
  useReconcile(!BILLING_PAGE.test(pathname));
  return null;
}
