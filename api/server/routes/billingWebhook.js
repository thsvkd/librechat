const express = require('express');
const { verifyWebhookSignature, parseTossWebhookEvent } = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');
const db = require('~/models');

/** Wiring only. Mounted with the global JSON parsers skipping this path (see
 *  `excludeBillingWebhookBodyParser` in api/server/index.js) because the HMAC is over the exact
 *  request bytes: signature first, then parse, then eventId dedupe, then the transition. An
 *  unverified body never reaches a log line or the JSON parse. */

const router = express.Router();

router.use(express.raw({ type: 'application/json', limit: '64kb' }));

router.post('/webhook', async (req, res) => {
  const securityKey = process.env.TOSS_WEBHOOK_SECURITY_KEY;
  if (!securityKey) {
    return res.status(404).json({ code: 'billing_disabled' });
  }

  const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
  const verified = verifyWebhookSignature({
    rawBody,
    signatureHeader: req.header('tosspayments-webhook-signature'),
    transmissionTime: req.header('tosspayments-webhook-transmission-time'),
    securityKey,
  });
  if (!verified) {
    /* Deliberately uninformative and unlogged beyond the fact: an attacker probes with forged
       bodies, so neither body nor header contents belong in logs. */
    logger.warn('[billing/webhook] Rejected: invalid signature');
    return res.status(400).json({ code: 'webhook_invalid_signature' });
  }

  let event;
  try {
    event = parseTossWebhookEvent(JSON.parse(rawBody));
  } catch {
    return res.status(400).json({ code: 'webhook_malformed_body' });
  }
  if (!event || !event.data || typeof event.data.orderId !== 'string') {
    return res.status(400).json({ code: 'webhook_malformed_body' });
  }

  let claimed = false;
  try {
    const fresh = await db.claimBillingEvent({
      orderId: event.data.orderId,
      paymentKey: event.data.paymentKey,
      eventId: event.eventId,
      eventType: event.eventType,
    });
    claimed = fresh;

    const order = await db.findBillingOrderByOrderId(event.data.orderId);
    const status = event.data.status ?? '';

    if (!fresh) {
      return res.status(200).json({ received: true, duplicate: true });
    }

    if (status === 'CANCELED' || event.eventType === 'CANCELED_PAYMENT') {
      /* Cancellation detected (from the admin console or a client-initiated cancel that already
         called Toss): move the lifecycle and claw back the unused credits. The recovery is fenced
         by recoveredTxId, so redelivered cancel events replay harmlessly. A provider failure here
         throws to the 500 path below, which releases the claim so the redelivery retries.
         `PARTIAL_CANCELED` alone carries no amount, so it is not recoverable here; Toss follows
         it with a `PAYMENT_STATUS_CHANGED` snapshot carrying `canceledAmount`, which takes the
         proportional branch below. */
      await db.setBillingOrderLifecycle(event.data.orderId, 'canceled', event.eventType);
      const { refundCredits } = require('../services/billingConfirmService');
      const outcome = await refundCredits({
        orderId: event.data.orderId,
        cancelReason: 'webhook_cancellation',
      });
      logger.info(
        `[billing/webhook] Cancel handled for order ${event.data.orderId}: ${outcome.ok ? outcome.status : outcome.code}`,
      );
      return res.status(200).json({ received: true });
    }

    if (event.eventType === 'PARTIAL_CANCELED') {
      /* No amount on this event type; record it and let the following status snapshot recover. */
      await db.setBillingOrderLifecycle(event.data.orderId, 'canceled', event.eventType);
      return res.status(200).json({ received: true });
    }

    if (typeof event.data.canceledAmount === 'number' && event.data.canceledAmount > 0) {
      /* A PAYMENT_STATUS_CHANGED snapshot carrying a cancellation delta (the partial-cancel path):
         recover the credits covering exactly this amount, fenced per order. */
      const { refundCredits } = require('../services/billingConfirmService');
      const outcome = await refundCredits({
        orderId: event.data.orderId,
        cancelAmountKrw: event.data.canceledAmount,
        cancelReason: 'webhook_partial_cancel',
      });
      logger.info(
        `[billing/webhook] Partial cancel handled for order ${event.data.orderId}: ${outcome.ok ? outcome.status : outcome.code}`,
      );
      return res.status(200).json({ received: true });
    }

    if (status === 'DONE' && order && order.status !== 'credited') {
      /* The client died between Toss success and our confirm: re-confirm through the same
         server-side path (idempotent; the grant is fenced by creditedTxId). */
      const { confirmPayment } = require('../services/billingConfirmService');
      const outcome = await confirmPayment({
        userId: order.userId,
        orderId: event.data.orderId,
        paymentKey: event.data.paymentKey ?? order.paymentKey,
      });
      if (!outcome || !outcome.ok) {
        logger.warn(
          `[billing/webhook] Recovery confirm refused for order ${event.data.orderId}: ${outcome && outcome.code}`,
        );
      }
    }
    return res.status(200).json({ received: true });
  } catch (error) {
    logger.error('[billing/webhook] Failed to process event', error);
    /* 500 asks Toss to retry. Release our claim so the redelivery actually reprocesses; a claim
       from an earlier successful pass is left alone (claimed tracks THIS delivery only). */
    if (claimed) {
      await db.deleteBillingEventByEventId(event.eventId).catch(() => {});
    }
    return res.status(500).json({ code: 'webhook_processing_failed' });
  }
});

module.exports = router;
