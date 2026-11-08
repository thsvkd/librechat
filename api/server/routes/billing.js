const express = require('express');
const { createOrderId, createPlanResolver } = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');
const db = require('~/models');
const { requireJwtAuth } = require('../middleware/');
const { confirmPayment } = require('../services/billingConfirmService');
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
  const resolvePlan = createPlanResolver(
    appConfig?.billing?.plans,
    Boolean(appConfig?.billing?.enabled),
  );
  const plan = resolvePlan(planId);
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

module.exports = router;
module.exports.billingEnabled = billingEnabled;
