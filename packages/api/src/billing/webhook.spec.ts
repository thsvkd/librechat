import crypto from 'crypto';
import { verifyWebhookSignature } from './webhook';

/** Mirrors the documented Toss shape: one or more `v1:<base64>` signatures over
 *  `${rawBody}:${transmissionTime}`, HMAC-SHA256 keyed with the webhook security key. */
function sign(body: string, transmissionTime: string, secret: string, extra = false): string {
  const mac = (key: string) =>
    `v1:${crypto.createHmac('sha256', key).update(`${body}:${transmissionTime}`).digest('base64')}`;
  const primary = mac(secret);
  return extra ? `${primary},${mac('wrong-key')}` : primary;
}

describe('verifyWebhookSignature', () => {
  const secret = 'test_webhook_security_key';
  const body = JSON.stringify({
    eventType: 'PAYMENT_STATUS_CHANGED',
    data: { paymentKey: 'p', orderId: 'o', status: 'DONE' },
  });
  const time = new Date().toISOString();

  it('accepts a valid single signature', () => {
    const header = sign(body, time, secret);
    expect(
      verifyWebhookSignature({
        rawBody: body,
        signatureHeader: header,
        transmissionTime: time,
        securityKey: secret,
      }),
    ).toBe(true);
  });

  it('accepts a header whose first signature is not the valid one (rotation)', () => {
    const header = `${sign(body, time, 'old-key')},${sign(body, time, secret)}`;
    expect(
      verifyWebhookSignature({
        rawBody: body,
        signatureHeader: header,
        transmissionTime: time,
        securityKey: secret,
      }),
    ).toBe(true);
  });

  it('rejects a signature made with another key', () => {
    const header = sign(body, time, 'attacker-key');
    expect(
      verifyWebhookSignature({
        rawBody: body,
        signatureHeader: header,
        transmissionTime: time,
        securityKey: secret,
      }),
    ).toBe(false);
  });

  it('rejects a tampered body', () => {
    const header = sign(body, time, secret);
    const tampered = body.replace('"DONE"', '"NOT_DONE"');
    expect(
      verifyWebhookSignature({
        rawBody: tampered,
        signatureHeader: header,
        transmissionTime: time,
        securityKey: secret,
      }),
    ).toBe(false);
  });

  it('rejects a replayed body under another transmission time', () => {
    const header = sign(body, time, secret);
    expect(
      verifyWebhookSignature({
        rawBody: body,
        signatureHeader: header,
        transmissionTime: new Date(Date.now() + 60_000).toISOString(),
        securityKey: secret,
      }),
    ).toBe(false);
  });

  it('rejects missing or malformed headers without throwing', () => {
    const args = { rawBody: body, transmissionTime: time, securityKey: secret };
    expect(verifyWebhookSignature({ ...args, signatureHeader: undefined })).toBe(false);
    expect(verifyWebhookSignature({ ...args, signatureHeader: '' })).toBe(false);
    expect(verifyWebhookSignature({ ...args, signatureHeader: 'not-a-signature' })).toBe(false);
    expect(verifyWebhookSignature({ ...args, signatureHeader: 'v2:abc' })).toBe(false);
  });

  it('rejects when the security key is unset (fail closed)', () => {
    const header = sign(body, time, secret);
    expect(
      verifyWebhookSignature({
        rawBody: body,
        signatureHeader: header,
        transmissionTime: time,
        securityKey: '',
      }),
    ).toBe(false);
  });

  /** Expected value computed outside this codebase (Python hmac) over the documented
   *  `{payload}:{tosspayments-webhook-transmission-time}` string; also checked against a real
   *  Toss test webhook. Guards against the spec mirroring the implementation's own assumption. */
  it('matches an independently computed signature for the documented string', () => {
    expect(
      verifyWebhookSignature({
        rawBody: '{"eventType":"PAYMENT_STATUS_CHANGED","data":{"orderId":"o"}}',
        signatureHeader: 'v1:N1P79ghA2ddOJqFnmnjEVrBuecmW0hg7NGwSL9MycIs=',
        transmissionTime: '2026-11-09T02:15:32+09:00',
        securityKey: 'vector-key',
      }),
    ).toBe(true);
  });
});
