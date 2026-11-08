import { Types } from 'mongoose';
import type { AppConfig } from '@librechat/data-schemas';
import type { BillingPlan, PlanResolver } from './confirm';
import type { TossClient } from './toss';
import { createCustomerKey, subscriptionOrderId } from './ids';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createPlanResolver } from './confirm';

const DAY_MS = 24 * 60 * 60 * 1000;
const LEASE_MS = 10 * 60 * 1000;
/** Upper bound on charges per runner tick, so one tick cannot run unbounded. */
const RENEWAL_BATCH = 100;

export type SubscriptionStatus = 'active' | 'past_due' | 'canceled';

/** The subscription row as the data-schemas methods return it; no Mongoose type crosses here.
 *  `billingKey` is present only on rows read by the charge paths. */
export interface SubscriptionRecord {
  _id: string;
  userId: string;
  customerKey: string;
  planId: string;
  status: SubscriptionStatus;
  billingKey?: string;
  periodStart?: Date | null;
  periodEnd: Date;
  nextChargeAt: Date;
  failCount: number;
  graceUntil?: Date | null;
}

type SubscriptionFence = { periodEnd: Date; failCount: number };
type SubscriptionPatch = {
  status?: SubscriptionStatus;
  periodStart?: Date;
  periodEnd?: Date;
  nextChargeAt?: Date;
  failCount?: number;
  graceUntil?: Date | null;
  clearBillingKey?: boolean;
};

type SubscriptionOrder = {
  orderId: string;
  status: 'pending' | 'confirmed' | 'credited' | 'failed' | 'canceled';
  amountKrw: number;
};

/** The client-facing view: the billing key and customer key never leave the server. */
export interface SubscriptionView {
  planId: string;
  status: SubscriptionStatus;
  periodStart: Date | null;
  periodEnd: Date;
  graceUntil: Date | null;
}

export function toSubscriptionView(record: SubscriptionRecord): SubscriptionView {
  return {
    planId: record.planId,
    status: record.status,
    periodStart: record.periodStart ?? null,
    periodEnd: record.periodEnd,
    graceUntil: record.graceUntil ?? null,
  };
}

export interface SubscriptionPolicy {
  /** Failed charges allowed within a day before `past_due`; retries are spread over the day. */
  retryLimit: number;
  /** Days a `past_due` subscription keeps retrying (daily) before it is canceled. */
  graceDays: number;
}

export interface SubscriptionSettings {
  resolvePlan: PlanResolver;
  policy: SubscriptionPolicy;
  renewalIntervalMs: number;
}

/** The yaml plans that carry a full price; `AppConfig` keeps them partial. */
function configuredPlans(appConfig?: Pick<AppConfig, 'billing'>): BillingPlan[] {
  return (appConfig?.billing?.plans ?? []).filter(
    (plan): plan is BillingPlan =>
      plan.planId != null && plan.kind != null && plan.amountKrw != null && plan.credits != null,
  );
}

/**
 * Whether recurring billing is on for this config, and with what plans and policy. Null keeps
 * today's behavior: billing off, the subscription toggle off, or no subscription plan. Built-in
 * `balance.autoRefillEnabled` also turns it off — design §4.3 refills subscribers only through
 * this module, and a global auto-refill would refill them a second time.
 */
export function getSubscriptionSettings(
  appConfig?: Pick<AppConfig, 'billing' | 'balance'>,
): SubscriptionSettings | null {
  const billing = appConfig?.billing;
  const subscription = billing?.subscription;
  if (!billing?.enabled || !subscription?.enabled || appConfig?.balance?.autoRefillEnabled) {
    return null;
  }
  const plans = configuredPlans(appConfig).filter(
    (plan) => plan.kind === 'subscription' && (plan.periodDays ?? 0) > 0,
  );
  if (plans.length === 0) {
    return null;
  }
  return {
    resolvePlan: createPlanResolver(plans, true),
    policy: { retryLimit: subscription.retryLimit ?? 3, graceDays: subscription.graceDays ?? 7 },
    renewalIntervalMs: (subscription.renewalIntervalMinutes ?? 60) * 60_000,
  };
}

/** The plan a one-off order may buy: with recurring billing on, subscription plans sell only
 *  through the billing-key flow, so `/orders` cannot mint a renewal-less "subscription". */
export function resolveOrderPlan(
  appConfig: Pick<AppConfig, 'billing' | 'balance'> | undefined,
  planId: string,
): BillingPlan | null {
  const plan = createPlanResolver(
    configuredPlans(appConfig),
    Boolean(appConfig?.billing?.enabled),
  )(planId);
  if (plan?.kind === 'subscription' && getSubscriptionSettings(appConfig)) {
    return null;
  }
  return plan;
}

/** Toss keys are opaque: no prefix or format checks, only printable ASCII and a length cap. */
function isOpaqueKey(value: string): boolean {
  return value.length > 0 && value.length <= 200 && /^[\x21-\x7e]+$/.test(value);
}

export type ChargeOutcome =
  | { ok: true; subscription: SubscriptionView }
  | { ok: false; code: 'charge_rejected' | 'toss_unavailable' | 'unknown_plan' };

export type SubscribeOutcome =
  | ChargeOutcome
  | {
      ok: false;
      code:
        | 'invalid_request'
        | 'unknown_plan'
        | 'customer_key_mismatch'
        | 'already_subscribed'
        | 'billing_auth_rejected'
        | 'toss_unavailable';
    };

export type CancelOutcome =
  | { ok: true; subscription: SubscriptionView }
  | { ok: false; code: 'not_subscribed' };

export interface SubscriptionDependencies {
  toss: Pick<TossClient, 'issueBillingKey' | 'chargeBillingKey'>;
  resolvePlan: PlanResolver;
  policy: SubscriptionPolicy;
  now?: () => Date;
  findSubscription: (userId: string) => Promise<SubscriptionRecord | null>;
  startSubscription: (data: {
    userId: string;
    customerKey: string;
    planId: string;
    billingKey: string;
    now: Date;
    leaseUntil: Date;
  }) => Promise<SubscriptionRecord | null>;
  claimDueSubscription: (now: Date, leaseUntil: Date) => Promise<SubscriptionRecord | null>;
  settleSubscription: (
    id: string,
    fence: SubscriptionFence,
    patch: SubscriptionPatch,
  ) => Promise<boolean>;
  cancelSubscription: (userId: string) => Promise<SubscriptionRecord | null>;
  /** Inserts a pending order; null when that orderId already exists (a replayed attempt). */
  createOrder: (data: {
    userId: string;
    orderId: string;
    kind: 'subscription';
    planId: string;
    amountKrw: number;
    credits: number;
  }) => Promise<SubscriptionOrder | null>;
  findOrderByOrderId: (orderId: string) => Promise<SubscriptionOrder | null>;
  markConfirmed: (orderId: string, paymentKey: string) => Promise<unknown>;
  markFailed: (orderId: string, failureCode: string) => Promise<unknown>;
  /** The order grant fence (`confirmed → credited` once); true for the single winner. The token
   *  must be a 24-hex ObjectId string, the column type. */
  markCredited: (orderId: string, transactionId: string) => Promise<boolean>;
  getBalanceCredits: (user: string) => Promise<number>;
  updateBalance: (args: { user: string; incrementValue: number }) => Promise<unknown>;
  /** Ledger row for the reset; the balance move is this module's own step. */
  recordTransaction: (tx: { user: string; rawAmount: number; orderId: string }) => Promise<void>;
}

export interface SubscriptionService {
  /** Issues the billing key from the auth redirect, stores it, and charges the first period. */
  subscribe(args: {
    userId: string;
    planId: string;
    authKey: string;
    customerKey: string;
  }): Promise<SubscribeOutcome>;
  /** Charges every due subscription once; safe to run from several processes at once. */
  renewDue(): Promise<{ attempted: number; charged: number }>;
  cancel(userId: string): Promise<CancelOutcome>;
}

/**
 * Card subscriptions on Toss billing keys (design §4.3). Every charge runs under a lease on the
 * subscription row (`claimDueSubscription` / `startSubscription`), against a per-attempt order
 * whose id seeds the Toss Idempotency-Key, and grants through the order's `creditedTxId` fence,
 * so concurrent runners, a crash mid-charge or a transport failure never charge or reset twice.
 * A successful charge replaces the balance with the plan's credits (`refillMode: reset`: no
 * carry-over). Refusals retry `retryLimit` times within a day, then the subscription turns
 * `past_due` and retries daily until `graceDays` pass, when it is canceled.
 */
export function createSubscriptionService(deps: SubscriptionDependencies): SubscriptionService {
  const clock = deps.now ?? (() => new Date());
  const retryMs = DAY_MS / deps.policy.retryLimit;

  async function resetCredits(userId: string, orderId: string, credits: number): Promise<void> {
    if (!(await deps.markCredited(orderId, new Types.ObjectId().toString()))) {
      return;
    }
    const delta = credits - (await deps.getBalanceCredits(userId));
    await deps.updateBalance({ user: userId, incrementValue: delta });
    await deps.recordTransaction({ user: userId, rawAmount: delta, orderId });
  }

  async function recordRefusal(
    record: SubscriptionRecord,
    fence: SubscriptionFence,
    now: Date,
    initial: boolean,
  ): Promise<ChargeOutcome> {
    const failCount = record.failCount + 1;
    if (initial) {
      /* The first charge decides whether a subscription exists at all; a refused card is not
         a subscriber, so nothing is left behind to retry. */
      await deps.settleSubscription(record._id, fence, {
        status: 'canceled',
        failCount,
        clearBillingKey: true,
      });
      return { ok: false, code: 'charge_rejected' };
    }
    if (record.status === 'active' && failCount < deps.policy.retryLimit) {
      await deps.settleSubscription(record._id, fence, {
        failCount,
        nextChargeAt: new Date(now.getTime() + retryMs),
      });
      return { ok: false, code: 'charge_rejected' };
    }
    const graceUntil =
      record.graceUntil ?? new Date(now.getTime() + deps.policy.graceDays * DAY_MS);
    await deps.settleSubscription(record._id, fence, {
      status: 'past_due',
      failCount,
      graceUntil,
      nextChargeAt: new Date(Math.min(now.getTime() + DAY_MS, graceUntil.getTime())),
    });
    return { ok: false, code: 'charge_rejected' };
  }

  /** Charges one leased subscription for the period starting at its `periodEnd`. */
  async function chargeLeased(
    record: SubscriptionRecord,
    now: Date,
    initial: boolean,
  ): Promise<ChargeOutcome> {
    const fence = { periodEnd: record.periodEnd, failCount: record.failCount };
    const plan = deps.resolvePlan(record.planId);
    if (!plan || plan.kind !== 'subscription' || !plan.periodDays || !record.billingKey) {
      /* The plan left the config (or the key is gone): nothing can price or pay the renewal. */
      await deps.settleSubscription(record._id, fence, {
        status: 'canceled',
        clearBillingKey: true,
      });
      return { ok: false, code: 'unknown_plan' };
    }
    if (record.status === 'past_due' && record.graceUntil && record.graceUntil <= now) {
      await deps.settleSubscription(record._id, fence, {
        status: 'canceled',
        clearBillingKey: true,
      });
      return { ok: false, code: 'charge_rejected' };
    }

    const orderId = subscriptionOrderId(record);
    const order =
      (await deps.createOrder({
        userId: record.userId,
        orderId,
        kind: 'subscription',
        planId: plan.planId,
        amountKrw: plan.amountKrw,
        credits: plan.credits,
      })) ?? (await deps.findOrderByOrderId(orderId));
    if (!order) {
      throw new Error('Subscription order vanished after insert');
    }

    if (order.status === 'failed' || order.status === 'canceled') {
      return recordRefusal(record, fence, now, initial);
    }
    if (order.status === 'pending') {
      const charged = await deps.toss.chargeBillingKey({
        billingKey: record.billingKey,
        customerKey: record.customerKey,
        orderId,
        orderName: plan.planId,
        amount: order.amountKrw,
      });
      if (!charged.ok && charged.code === 'network') {
        /* Unknown outcome: keep the attempt (same orderId, same Idempotency-Key) for the next
           run, which replays Toss's answer instead of charging again. */
        await deps.settleSubscription(record._id, fence, {
          nextChargeAt: new Date(now.getTime() + retryMs),
        });
        return { ok: false, code: 'toss_unavailable' };
      }
      if (!charged.ok || charged.status !== 'DONE') {
        await deps.markFailed(orderId, charged.ok ? 'toss_not_done' : `toss_${charged.code}`);
        return recordRefusal(record, fence, now, initial);
      }
      await deps.markConfirmed(orderId, charged.paymentKey);
    }

    await resetCredits(record.userId, orderId, plan.credits);

    /* A late renewal keeps the schedule; a recovery from past_due starts a fresh period now. */
    const periodStart = record.status === 'active' ? record.periodEnd : now;
    const periodEnd = new Date(periodStart.getTime() + plan.periodDays * DAY_MS);
    await deps.settleSubscription(record._id, fence, {
      status: 'active',
      periodStart,
      periodEnd,
      nextChargeAt: periodEnd,
      failCount: 0,
      graceUntil: null,
    });
    return {
      ok: true,
      subscription: toSubscriptionView({
        ...record,
        status: 'active',
        periodStart,
        periodEnd,
        graceUntil: null,
      }),
    };
  }

  async function subscribe(args: {
    userId: string;
    planId: string;
    authKey: string;
    customerKey: string;
  }): Promise<SubscribeOutcome> {
    if (!isOpaqueKey(args.authKey) || !isOpaqueKey(args.customerKey)) {
      return { ok: false, code: 'invalid_request' };
    }
    const plan = deps.resolvePlan(args.planId);
    if (!plan || plan.kind !== 'subscription') {
      return { ok: false, code: 'unknown_plan' };
    }
    if (args.customerKey !== createCustomerKey(args.userId)) {
      return { ok: false, code: 'customer_key_mismatch' };
    }
    const existing = await deps.findSubscription(args.userId);
    if (existing?.status === 'active') {
      return { ok: false, code: 'already_subscribed' };
    }

    const issued = await deps.toss.issueBillingKey({
      authKey: args.authKey,
      customerKey: args.customerKey,
    });
    if (!issued.ok) {
      return {
        ok: false,
        code: issued.code === 'network' ? 'toss_unavailable' : 'billing_auth_rejected',
      };
    }

    const now = clock();
    const record = await deps.startSubscription({
      userId: args.userId,
      customerKey: args.customerKey,
      planId: plan.planId,
      billingKey: issued.billingKey,
      now,
      leaseUntil: new Date(now.getTime() + LEASE_MS),
    });
    if (!record) {
      return { ok: false, code: 'already_subscribed' };
    }
    return chargeLeased(record, now, true);
  }

  async function renewDue(): Promise<{ attempted: number; charged: number }> {
    let attempted = 0;
    let charged = 0;
    for (let i = 0; i < RENEWAL_BATCH; i++) {
      const now = clock();
      const record = await deps.claimDueSubscription(now, new Date(now.getTime() + LEASE_MS));
      if (!record) {
        break;
      }
      attempted++;
      /* An operational failure leaves the lease to expire, so a later tick retries the same
         attempt; the order fence and the idempotent charge make that replay safe. */
      const outcome = await chargeLeased(record, now, false);
      if (outcome.ok) {
        charged++;
      }
    }
    return { attempted, charged };
  }

  async function cancel(userId: string): Promise<CancelOutcome> {
    const record = await deps.cancelSubscription(userId);
    if (!record) {
      return { ok: false, code: 'not_subscribed' };
    }
    return { ok: true, subscription: toSubscriptionView(record) };
  }

  return { subscribe, renewDue, cancel };
}

/** Runs `renewDue` on an interval inside a system (tenant-less) context; overlapping ticks skip. */
export function startSubscriptionRenewals(deps: {
  renewDue: () => Promise<unknown>;
  intervalMs: number;
  runAsSystem: <T>(callback: () => Promise<T>) => Promise<T>;
  logger: Pick<Console, 'error'>;
}): { stop: () => void; runOnce: () => Promise<void> } {
  let running = false;
  async function tick(): Promise<void> {
    if (running) {
      return;
    }
    running = true;
    try {
      await deps.runAsSystem(deps.renewDue);
    } catch (error) {
      deps.logger.error('[billing] Subscription renewal failed:', getSafeErrorMetadata(error));
    } finally {
      running = false;
    }
  }
  const interval = setInterval(tick, deps.intervalMs);
  interval.unref?.();
  void tick();
  return { stop: () => clearInterval(interval), runOnce: tick };
}
