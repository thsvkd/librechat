import crypto from 'node:crypto';
import { isValidObjectId } from 'mongoose';

/** A merchant order id: 6-64 chars, letters/digits/-_= , unpredictable tail. */
export function createOrderId(userId: string): string {
  const owner = isValidObjectId(userId) ? userId.slice(-8) : crypto.randomBytes(4).toString('hex');
  const tail = crypto.randomBytes(12).toString('base64url');
  return `lc_${owner}_${tail}`;
}

/** One order per subscription charge attempt: the same attempt always yields the same id (and so
 *  the same Toss Idempotency-Key), while a new period or a retry after a refusal yields a new one.
 *  The `lc_s<n>_` prefix never collides with `createOrderId`, whose owner part is hex. */
export function subscriptionOrderId(attempt: {
  _id: string;
  failCount: number;
  periodEnd: Date;
}): string {
  return `lc_s${attempt.failCount}_${attempt._id}_${attempt.periodEnd.getTime().toString(36)}`;
}

/** The fixed ledger transaction id for a subscription charge (24-hex, an ObjectId): the replay
 *  guard that lets an interrupted grant be redone without a second ledger row. */
export function subscriptionLedgerId(orderId: string): string {
  return crypto.createHash('sha256').update(`ledger:${orderId}`).digest('hex').slice(0, 24);
}

/** One-way fingerprint of a Toss billing `authKey`; the raw key is never stored. */
export function hashAuthKey(authKey: string): string {
  return crypto.createHash('sha256').update(authKey).digest('hex');
}

/** Whether an order was charged on a billing key (so it must never go through payment confirm). */
export function isSubscriptionOrderId(orderId: string): boolean {
  return /^lc_s\d+_/.test(orderId);
}

/** Toss customerKey: 22-50 chars with at least one special char; the user id is an opaque
 *  ObjectId, so nothing personal (email, phone) reaches the PG this way. */
export function createCustomerKey(userId: string): string {
  if (!isValidObjectId(userId)) {
    throw new Error('createCustomerKey: expected a user id');
  }
  return `lc-user=${userId}`;
}

/** The gateway-side default of 6 credits per raw token (`defaultRate`, data-schemas tx).
 *  Price tables state credit amounts; this constant is the only place credits and raw tokens
 *  convert, so a rate change is one edit with its tests. */
export const DEFAULT_CREDITS_PER_TOKEN = 6;

/** Raw tokens a plan's credits buy at the default rate. */
export function rawTokensFromCredits(credits: number): number {
  return Math.floor(credits / DEFAULT_CREDITS_PER_TOKEN);
}

/** Idempotency key for every Toss POST (UUID v4, valid 15 days server-side). */
export function idempotencyKey(seed?: string): string {
  if (seed) {
    const digest = crypto.createHash('sha256').update(seed).digest();
    return uuidFromBytes(digest);
  }
  return uuidFromBytes(crypto.randomBytes(16));
}

function uuidFromBytes(bytes: Buffer): string {
  const b = Uint8Array.from(bytes.subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
