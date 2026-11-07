import { createOrderId, createCustomerKey, idempotencyKey, rawTokensFromCredits } from './ids';

describe('billing ids', () => {
  describe('createOrderId', () => {
    it('fits the documented 6-64 char charset and stays unpredictable', () => {
      const userId = '507f1f77bcf86cd799439011';
      const ids = new Set<string>();
      for (let i = 0; i < 50; i++) {
        ids.add(createOrderId(userId));
      }
      expect(ids.size).toBe(50);
      for (const id of ids) {
        expect(id).toMatch(/^lc_[0-9a-f]{8}_[A-Za-z0-9_-]+$/);
      }
    });

    it('never exceeds 64 characters', () => {
      expect(createOrderId('507f1f77bcf86cd799439011').length).toBeLessThanOrEqual(64);
    });

    it('falls back to a random owner segment for non-object ids', () => {
      const id = createOrderId('not-an-objectid');
      expect(id).toMatch(/^lc_[0-9a-f]{8}_[A-Za-z0-9_-]+$/);
    });
  });

  describe('createCustomerKey', () => {
    it('meets the 22-50 char rule with a required special character', () => {
      const key = createCustomerKey('507f1f77bcf86cd799439011');
      expect(key.length).toBeGreaterThanOrEqual(22);
      expect(key.length).toBeLessThanOrEqual(50);
      expect(key).toMatch(/[-_=.@]/);
    });

    it('rejects a non user id', () => {
      expect(() => createCustomerKey('email@example.com')).toThrow();
    });
  });

  describe('idempotencyKey', () => {
    it('is a UUID v4', () => {
      expect(idempotencyKey()).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
    });

    it('is deterministic from a seed so retries reuse it', () => {
      expect(idempotencyKey('order-1')).toBe(idempotencyKey('order-1'));
      expect(idempotencyKey('order-1')).not.toBe(idempotencyKey('order-2'));
    });
  });

  describe('rawTokensFromCredits', () => {
    it('converts at the default rate of 6 credits per token', () => {
      expect(rawTokensFromCredits(900000)).toBe(150000);
      expect(rawTokensFromCredits(20000)).toBeCloseTo(3333, 0);
      expect(rawTokensFromCredits(5)).toBe(0);
    });
  });
});
