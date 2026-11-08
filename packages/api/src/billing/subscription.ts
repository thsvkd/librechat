import { logger } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import type { BillingPlan, PlanResolver } from './confirm';
import type { TossClient } from './toss';
import { hashAuthKey, createCustomerKey, subscriptionOrderId, subscriptionLedgerId } from './ids';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createPlanResolver } from './confirm';
import { isUncertainFailure } from './toss';

const DAY_MS = 24 * 60 * 60 * 1000;
const LEASE_MS = 10 * 60 * 1000;
/** First retry delay for an unanswered FIRST charge. The subscriber is waiting on a pending screen
 *  and Toss replays the settled answer for the same Idempotency-Key, so minutes, not the 8h
 *  renewal retry, is the right first wait; later waits double with the time already waited. */
const INITIAL_RETRY_MS = 5 * 60 * 1000;
/** How long an unanswered first charge keeps retrying before it is parked for an operator: a day
 *  outlasts an outage, and past it the order needs reconciling by hand, not more requests. */
const INITIAL_RETRY_WINDOW_MS = DAY_MS;
/** Upper bound on charges per runner tick, so one tick cannot run unbounded. */
const RENEWAL_BATCH = 100;
/** Charge states that are a definite "no money moved"; any other non-DONE state is unsettled. */
const REFUSED_STATUSES = new Set(['ABORTED', 'EXPIRED', 'CANCELED']);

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
  nextChargeAt: Date | null;
  failCount: number;
  graceUntil?: Date | null;
  authKeyHashes?: string[];
}

type SubscriptionFence = { periodEnd: Date; failCount: number };
type SubscriptionPatch = {
  status?: SubscriptionStatus;
  periodStart?: Date;
  periodEnd?: Date;
  nextChargeAt?: Date | null;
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
  /** The first charge has not settled yet (no period has been paid for). */
  pending: boolean;
}

export function toSubscriptionView(record: SubscriptionRecord): SubscriptionView {
  return {
    planId: record.planId,
    status: record.status,
    pending: record.status !== 'canceled' && record.periodStart == null,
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

/** Says at startup why an enabled subscription toggle has no effect (no secrets logged). */
export function warnIfSubscriptionsBlocked(
  appConfig: Pick<AppConfig, 'billing' | 'balance'> | undefined,
  log: Pick<Console, 'warn'>,
): void {
  if (appConfig?.billing?.subscription?.enabled && appConfig.balance?.autoRefillEnabled) {
    log.warn(
      '[billing] billing.subscription.enabled is set, but subscriptions stay OFF while ' +
        'balance.autoRefillEnabled is on (subscribers would be refilled twice).',
    );
  }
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
        | 'subscription_pending'
        | 'auth_key_reused'
        | 'billing_auth_rejected'
        | 'toss_unavailable';
    };

export type CancelOutcome =
  | { ok: true; subscription: SubscriptionView }
  | { ok: false; code: 'not_subscribed' | 'renewal_in_progress' | 'subscription_pending' };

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
    authKeyHash: string;
    now: Date;
    leaseUntil: Date;
  }) => Promise<SubscriptionRecord | null>;
  claimDueSubscription: (now: Date, leaseUntil: Date) => Promise<SubscriptionRecord | null>;
  settleSubscription: (
    id: string,
    fence: SubscriptionFence,
    patch: SubscriptionPatch,
  ) => Promise<boolean>;
  /** Null when nothing may be canceled now: no live row, a charge holds the lease, or the first
   *  charge is unsettled. */
  cancelSubscription: (userId: string, now: Date) => Promise<SubscriptionRecord | null>;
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
  /** `pending → confirmed`; returns the row as it now stands (any status), or null. */
  markConfirmed: (orderId: string, paymentKey: string) => Promise<SubscriptionOrder | null>;
  markFailed: (orderId: string, failureCode: string) => Promise<unknown>;
  /** The order grant fence (`confirmed → credited` once); true for the single winner. The token
   *  must be a 24-hex ObjectId string, the column type. */
  markCredited: (orderId: string, transactionId: string) => Promise<boolean>;
  getBalanceCredits: (user: string) => Promise<number>;
  /** Sets the balance to an absolute value in one optimistic-concurrency write (the reset). */
  setBalanceCredits: (user: string, credits: number) => Promise<unknown>;
  /** Ledger row for the reset under a fixed id; a replay with the same id writes nothing. */
  recordLedger: (entry: {
    transactionId: string;
    user: string;
    rawAmount: number;
    orderId: string;
  }) => Promise<boolean>;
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
 * so concurrent runners, a crash mid-charge or an unanswered request never charge or reset twice.
 * A successful charge replaces the balance with the plan's credits (`refillMode: reset`: no
 * carry-over). Only a definite card refusal counts as a failure: `retryLimit` of those within a
 * day turn the subscription `past_due`, which retries daily until `graceDays` pass, then cancels.
 */
export function createSubscriptionService(deps: SubscriptionDependencies): SubscriptionService {
  const clock = deps.now ?? (() => new Date());
  const retryMs = DAY_MS / deps.policy.retryLimit;

  /**
   * Grants a paid period: ledger row (fixed id), absolute balance, then the order fence last. A
   * failure at any step leaves the order `confirmed`, so the next claim of the same attempt redoes
   * the remaining steps once; the fixed id keeps the ledger to one row. Known limit: if the balance
   * was already set and credits were spent before the replay, the replay sets it back to the plan.
   */
  async function grantPeriod(userId: string, orderId: string, credits: number): Promise<void> {
    const transactionId = subscriptionLedgerId(orderId);
    const previous = await deps.getBalanceCredits(userId);
    await deps.recordLedger({
      transactionId,
      user: userId,
      rawAmount: credits - previous,
      orderId,
    });
    await deps.setBalanceCredits(userId, credits);
    await deps.markCredited(orderId, transactionId);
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

  /** Charges one leased subscription. A row whose first charge never settled (`periodStart`
   *  null) is still "initial": a definite refusal ends it instead of starting retries. */
  async function chargeLeased(record: SubscriptionRecord, now: Date): Promise<ChargeOutcome> {
    const initial = record.periodStart == null;
    const fence = { periodEnd: record.periodEnd, failCount: record.failCount };
    const orderId = subscriptionOrderId(record);
    const retryLater = async (): Promise<ChargeOutcome> => {
      /* Outcome unknown (or the secret key was refused): the same attempt later, with the same
         orderId and Idempotency-Key, so Toss replays its answer instead of charging again. It never
         counts toward past_due and never drops the key. */
      if (!initial) {
        await deps.settleSubscription(record._id, fence, {
          nextChargeAt: new Date(now.getTime() + retryMs),
        });
        return { ok: false, code: 'toss_unavailable' };
      }
      /* A pending row keeps its start time as `periodEnd`, so this is the time since the first try. */
      const waited = now.getTime() - record.periodEnd.getTime();
      if (waited >= INITIAL_RETRY_WINDOW_MS) {
        /* Parked, not canceled: the key and the pending order stay so Toss's real answer can still
           be reconciled, and a second subscribe stays refused as `subscription_pending`. */
        logger.error(
          `[billing] Subscription ${record._id} first charge unresolved after a day; ` +
            `retries stopped, reconcile order ${orderId} with Toss`,
        );
        await deps.settleSubscription(record._id, fence, { nextChargeAt: null });
        return { ok: false, code: 'toss_unavailable' };
      }
      const delay = Math.min(retryMs, Math.max(INITIAL_RETRY_MS, waited));
      await deps.settleSubscription(record._id, fence, {
        nextChargeAt: new Date(now.getTime() + delay),
      });
      return { ok: false, code: 'toss_unavailable' };
    };

    if (!record.billingKey) {
      await deps.settleSubscription(record._id, fence, { status: 'canceled' });
      return { ok: false, code: 'charge_rejected' };
    }
    const plan = deps.resolvePlan(record.planId);
    if (!plan || plan.kind !== 'subscription' || !plan.periodDays) {
      /* A plan missing from the config may be a bad deploy; subscribers and their keys must
         survive it, so skip this tick and say so. */
      logger.warn(`[billing] Subscription ${record._id} skipped: its plan is not configured`);
      await deps.settleSubscription(record._id, fence, {
        nextChargeAt: new Date(now.getTime() + retryMs),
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

    let settled = order;
    if (settled.status === 'failed' || settled.status === 'canceled') {
      return recordRefusal(record, fence, now, initial);
    }
    if (settled.status === 'pending') {
      const charged = await deps.toss.chargeBillingKey({
        billingKey: record.billingKey,
        customerKey: record.customerKey,
        orderId,
        orderName: plan.planId,
        amount: order.amountKrw,
      });
      if (!charged.ok && charged.code === 'unauthorized') {
        /* The secret key was refused (missing or rotated): an operator problem, not the card's. */
        logger.error('[billing] Toss refused the secret key; subscription charges are paused', {
          status: charged.status,
        });
        return retryLater();
      }
      if (!charged.ok && isUncertainFailure(charged.code)) {
        return retryLater();
      }
      if (charged.ok && charged.status !== 'DONE' && !REFUSED_STATUSES.has(charged.status)) {
        return retryLater();
      }
      if (!charged.ok || charged.status !== 'DONE') {
        await deps.markFailed(orderId, charged.ok ? 'toss_not_done' : `toss_${charged.code}`);
        return recordRefusal(record, fence, now, initial);
      }
      const confirmed = await deps.markConfirmed(orderId, charged.paymentKey);
      if (confirmed?.status !== 'confirmed' && confirmed?.status !== 'credited') {
        /* The row moved under us (e.g. a cancel webhook): neither grant nor advance. The lease
           expires and the replay acts on the order's real state. */
        throw new Error('Subscription order could not be confirmed');
      }
      settled = confirmed;
    }

    if (settled.status !== 'credited') {
      await grantPeriod(record.userId, orderId, plan.credits);
    }

    /* A renewal keeps the schedule only while it is within the one-day refusal-retry window; the
       first charge, a recovery from past_due, or a later renewal (runner down, long outage) starts
       the period now, so missed periods are skipped and two renewals never land close together. */
    const periodMs = plan.periodDays * DAY_MS;
    const keepSchedule =
      !initial && record.status === 'active' && now.getTime() - record.periodEnd.getTime() < DAY_MS;
    const periodStart = keepSchedule ? record.periodEnd : now;
    const periodEnd = new Date(periodStart.getTime() + periodMs);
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
      return {
        ok: false,
        code: existing.periodStart == null ? 'subscription_pending' : 'already_subscribed',
      };
    }
    /* A replayed success URL carries an authKey this account already consumed. */
    const authKeyHash = hashAuthKey(args.authKey);
    if (existing?.authKeyHashes?.includes(authKeyHash)) {
      return { ok: false, code: 'auth_key_reused' };
    }

    const issued = await deps.toss.issueBillingKey({
      authKey: args.authKey,
      customerKey: args.customerKey,
    });
    if (!issued.ok) {
      if (issued.code === 'unauthorized') {
        logger.error('[billing] Toss refused the secret key; billing keys cannot be issued', {
          status: issued.status,
        });
      }
      return {
        ok: false,
        code:
          isUncertainFailure(issued.code) || issued.code === 'unauthorized'
            ? 'toss_unavailable'
            : 'billing_auth_rejected',
      };
    }

    const now = clock();
    const record = await deps.startSubscription({
      userId: args.userId,
      customerKey: args.customerKey,
      planId: plan.planId,
      billingKey: issued.billingKey,
      authKeyHash,
      now,
      leaseUntil: new Date(now.getTime() + LEASE_MS),
    });
    if (!record) {
      /* Refused atomically: a live row, a lease, or (a concurrent post of) a consumed authKey. */
      const current = await deps.findSubscription(args.userId);
      return {
        ok: false,
        code: current?.authKeyHashes?.includes(authKeyHash)
          ? 'auth_key_reused'
          : 'already_subscribed',
      };
    }
    return chargeLeased(record, now);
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
      try {
        if ((await chargeLeased(record, now)).ok) {
          charged++;
        }
      } catch (error) {
        /* One row's operational failure must not starve the rest. It keeps its lease, so this
           tick cannot claim it again; after expiry the replay is safe (order fence, idempotent
           charge, fixed ledger id). */
        logger.error(
          `[billing] Subscription ${record._id} renewal failed:`,
          getSafeErrorMetadata(error),
        );
      }
    }
    return { attempted, charged };
  }

  async function cancel(userId: string): Promise<CancelOutcome> {
    const record = await deps.cancelSubscription(userId, clock());
    if (!record) {
      const existing = await deps.findSubscription(userId);
      if (existing == null || existing.status === 'canceled') {
        return { ok: false, code: 'not_subscribed' };
      }
      return {
        ok: false,
        code: existing.periodStart == null ? 'subscription_pending' : 'renewal_in_progress',
      };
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
