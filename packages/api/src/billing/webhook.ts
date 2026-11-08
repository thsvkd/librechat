import crypto from 'crypto';

/**
 * Verifies a Toss Payments webhook body against the `tosspayments-webhook-signature` header.
 * The header carries one or more comma-separated `v1:<base64>` HMAC-SHA256 signatures over
 * `${rawBody}:${transmissionTime}`, keyed with the webhook security key (developer center, API keys, 보안 키); several arrive at once
 * during key rotation, so any valid match accepts. Fails closed on missing inputs and never
 * throws, so an unauthenticated body cannot reach a log or the parser behind this check.
 */
export function verifyWebhookSignature({
  rawBody,
  signatureHeader,
  transmissionTime,
  securityKey,
}: {
  rawBody: string;
  signatureHeader: string | undefined | null;
  transmissionTime: string | undefined | null;
  securityKey: string;
}): boolean {
  if (!securityKey || !signatureHeader || !transmissionTime || !rawBody) {
    return false;
  }

  const expected = crypto
    .createHmac('sha256', securityKey)
    .update(`${rawBody}:${transmissionTime}`)
    .digest();

  const candidates = signatureHeader.split(',');
  let matched = false;
  for (const candidate of candidates) {
    const value = candidate.trim();
    if (!value.startsWith('v1:')) {
      continue;
    }
    const provided = Buffer.from(value.slice('v1:'.length), 'base64');
    if (provided.length === expected.length && crypto.timingSafeEqual(provided, expected)) {
      matched = true;
      /* Keep checking the rest so timing does not reveal which position verified. */
    }
  }

  return matched;
}
