const express = require('express');
const {
  createOrderId,
  resolveOrderPlan,
  createCustomerKey,
  toSubscriptionView,
  getReconcileWindowMs,
} = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');
const db = require('~/models');
const { requireJwtAuth } = require('../middleware/');
const { confirmPayment, reconcilePendingOrders } = require('../services/billingConfirmService');
const { getSubscriptionService } = require('../services/billingSubscriptionService');
const { getAppConfig } = require('~/server/services/Config');

/** Wiring only: order lifecycle endpoints. The price table, confirm flow and grant fencing live
 *  in @librechat/api (shared with the webhook recovery path via billingConfirmService); plans
 *  come from `librechat.yaml` (`billing.plans`) and the client never supplies an amount. Billing
 *  is disabled (404) until `TOSS_SECRET_KEY` exists, so a misconfigured deployment exposes
 *  neither routes nor half-wired behavior. */

function billingEnabled() {
  return Boolean(process.env.TOSS_SECRET_KEY);
}

const disabled = (_req, res) => res.status(404).json({ code: 'billing_disabled' });

const router = express.Router();

/** POST /api/billing/orders {planId} — server fixes amount and credits from the configured plan. */
router.post('/orders', requireJwtAuth, async (req, res) => {
  if (!billingEnabled()) {
    return disabled(req, res);
  }
  const { planId } = req.body ?? {};
  if (typeof planId !== 'string') {
    return res.status(400).json({ code: 'unknown_plan' });
  }
  const appConfig =
    req.config ?? (await getAppConfig({ role: req.user?.role, userId: req.user?.id }));
  const plan = resolveOrderPlan(appConfig, planId);
  if (!plan) {
    return res.status(400).json({ code: 'unknown_plan' });
  }
  const userId = req.user?.id ?? req.user?._id?.toString();
  if (!userId) {
    return res.status(401).json({ code: 'unauthenticated' });
  }

  try {
    const orderId = createOrderId(userId);
    const order = await db.createBillingOrder({
      userId,
      orderId,
      kind: plan.kind,
      planId: plan.planId,
      amountKrw: plan.amountKrw,
      credits: plan.credits,
    });
    if (!order) {
      /* A collision on a 12-random-byte order id is an operational anomaly, not user input;
         it must reach the log, never read as a plan error. */
      throw new Error('order id collision');
    }
    return res.status(201).json({
      orderId,
      amountKrw: plan.amountKrw,
      credits: plan.credits,
      planId: plan.planId,
    });
  } catch (error) {
    logger.error('[billing/orders] Failed to create order', error);
    return res.status(500).json({ code: 'order_create_failed' });
  }
});

/** POST /api/billing/confirm {paymentKey, orderId} — the sole grant trigger. */
router.post('/confirm', requireJwtAuth, async (req, res) => {
  if (!billingEnabled()) {
    return disabled(req, res);
  }
  const { paymentKey, orderId } = req.body ?? {};
  if (typeof paymentKey !== 'string' || typeof orderId !== 'string') {
    return res.status(400).json({ code: 'invalid_request' });
  }
  const userId = req.user?.id ?? req.user?._id?.toString();
  if (!userId) {
    return res.status(401).json({ code: 'unauthenticated' });
  }

  try {
    const outcome = await confirmPayment({ userId, orderId, paymentKey });
    if (outcome.ok) {
      const balance = await db.findBalanceByUser(userId, { applyReset: false });
      return res.status(200).json({
        ok: true,
        status: outcome.status,
        tokenCredits: balance?.tokenCredits ?? null,
      });
    }
    const status =
      outcome.code === 'order_not_found' || outcome.code === 'order_not_owned' ? 404 : 402;
    return res.status(status).json({ ok: false, code: outcome.code });
  } catch (error) {
    if (error && error.code === 'toss_unavailable') {
      return res.status(502).json({ ok: false, code: 'toss_unavailable' });
    }
    logger.error('[billing/confirm] Failed to confirm payment', error);
    return res.status(500).json({ ok: false, code: 'confirm_failed' });
  }
});

/** POST /api/billing/reconcile — settles the caller's own recent top-ups whose browser never
 *  returned to confirm them. Answers counts only. */
router.post('/reconcile', requireJwtAuth, async (req, res) => {
  if (!billingEnabled()) {
    return disabled(req, res);
  }
  const userId = req.user?.id ?? req.user?._id?.toString();
  if (!userId) {
    return res.status(401).json({ code: 'unauthenticated' });
  }
  try {
    const appConfig =
      req.config ?? (await getAppConfig({ role: req.user?.role, userId: req.user?.id }));
    const { checked, credited } = await reconcilePendingOrders({
      userId,
      windowMs: getReconcileWindowMs(appConfig),
    });
    return res.status(200).json({ checked, credited });
  } catch (error) {
    logger.error('[billing/reconcile] Failed to reconcile orders', error);
    return res.status(500).json({ code: 'reconcile_failed' });
  }
});

/** GET /api/billing/orders — the caller's recent orders for the billing page. */
router.get('/orders', requireJwtAuth, async (req, res) => {
  if (!billingEnabled()) {
    return disabled(req, res);
  }
  const userId = req.user?.id ?? req.user?._id?.toString();
  if (!userId) {
    return res.status(401).json({ code: 'unauthenticated' });
  }
  try {
    const orders = await db.findBillingOrdersByUser(userId);
    return res.status(200).json({
      orders: orders.map((order) => ({
        orderId: order.orderId,
        planId: order.planId,
        kind: order.kind,
        amountKrw: order.amountKrw,
        credits: order.credits,
        status: order.status,
        createdAt: order.createdAt,
      })),
    });
  } catch (error) {
    logger.error('[billing/orders] Failed to list orders', error);
    return res.status(500).json({ code: 'orders_list_failed' });
  }
});

/** HTTP status for each typed subscription failure; the body carries only the stable code. */
const subscriptionFailureStatus = {
  invalid_request: 400,
  unknown_plan: 400,
  customer_key_mismatch: 400,
  already_subscribed: 409,
  subscription_pending: 409,
  auth_key_reused: 409,
  renewal_in_progress: 409,
  not_subscribed: 404,
  billing_auth_rejected: 402,
  charge_rejected: 402,
  toss_unavailable: 502,
};

/** Resolves the caller and the subscription service, or answers 401/404 itself. */
async function subscriptionContext(req, res) {
  if (!billingEnabled()) {
    disabled(req, res);
    return null;
  }
  const userId = req.user?.id ?? req.user?._id?.toString();
  if (!userId) {
    res.status(401).json({ code: 'unauthenticated' });
    return null;
  }
  const appConfig =
    req.config ?? (await getAppConfig({ role: req.user?.role, userId: req.user?.id }));
  const service = getSubscriptionService(appConfig);
  if (!service) {
    res.status(404).json({ code: 'subscriptions_disabled' });
    return null;
  }
  return { userId, service };
}

/** GET /api/billing/subscription — the caller's subscription (never its billing key) and the
 *  customerKey the Toss billing-auth window needs. */
router.get('/subscription', requireJwtAuth, async (req, res) => {
  try {
    const context = await subscriptionContext(req, res);
    if (!context) {
      return;
    }
    const record = await db.findBillingSubscriptionByUser(context.userId);
    return res.status(200).json({
      subscription: record ? toSubscriptionView(record) : null,
      customerKey: createCustomerKey(context.userId),
    });
  } catch (error) {
    logger.error('[billing/subscription] Failed to read subscription', error);
    return res.status(500).json({ code: 'subscription_read_failed' });
  }
});

/** POST /api/billing/subscription {planId, authKey, customerKey} — issues the billing key from the
 *  Toss billing-auth redirect and charges the first period. */
router.post('/subscription', requireJwtAuth, async (req, res) => {
  const { planId, authKey, customerKey } = req.body ?? {};
  if (
    typeof planId !== 'string' ||
    typeof authKey !== 'string' ||
    typeof customerKey !== 'string'
  ) {
    return res.status(400).json({ ok: false, code: 'invalid_request' });
  }
  try {
    const context = await subscriptionContext(req, res);
    if (!context) {
      return;
    }
    const outcome = await context.service.subscribe({
      userId: context.userId,
      planId,
      authKey,
      customerKey,
    });
    if (outcome.ok) {
      return res.status(201).json({ subscription: outcome.subscription });
    }
    return res
      .status(subscriptionFailureStatus[outcome.code] ?? 400)
      .json({ ok: false, code: outcome.code });
  } catch (error) {
    logger.error('[billing/subscription] Failed to start subscription', error);
    return res.status(500).json({ ok: false, code: 'subscription_start_failed' });
  }
});

/** DELETE /api/billing/subscription — cancels renewals and drops the stored billing key. */
router.delete('/subscription', requireJwtAuth, async (req, res) => {
  try {
    const context = await subscriptionContext(req, res);
    if (!context) {
      return;
    }
    const outcome = await context.service.cancel(context.userId);
    if (outcome.ok) {
      return res.status(200).json({ subscription: outcome.subscription });
    }
    return res
      .status(subscriptionFailureStatus[outcome.code] ?? 404)
      .json({ ok: false, code: outcome.code });
  } catch (error) {
    logger.error('[billing/subscription] Failed to cancel subscription', error);
    return res.status(500).json({ ok: false, code: 'subscription_cancel_failed' });
  }
});

module.exports = router;
module.exports.billingEnabled = billingEnabled;
