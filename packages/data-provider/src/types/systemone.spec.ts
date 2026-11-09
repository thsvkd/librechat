import { systemOneRequestSchema, systemOneResponseSchema } from './systemone';
const image =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0xkAAAAASUVORK5CYII=';
const question = { type: 'noul', instructions: 'Is there a receipt?' };
describe('System1 image and device contracts', () => {
  it('preserves image-only requests and explicit device', () => {
    const payload = { state: '', question, images: [image], device: 'gpu' };
    expect(systemOneRequestSchema.safeParse(payload).success).toBe(true);
    expect(systemOneRequestSchema.parse(payload)).toEqual(payload);
  });
  it('requires text or at least one attachment', () => {
    expect(systemOneRequestSchema.safeParse({ state: ' ', question }).success).toBe(false);
  });
  it('rejects remote, vector, oversized and excessive attachments', () => {
    for (const images of [
      ['https://example.com/a.png'],
      ['data:image/svg+xml;base64,PHN2Zz4='],
      Array(5).fill(image),
      ['data:image/png;base64,' + 'A'.repeat(524292)],
    ]) {
      expect(systemOneRequestSchema.safeParse({ state: 'x', question, images }).success).toBe(
        false,
      );
    }
  });
  it('rejects arbitrary devices instead of stripping the selection', () => {
    expect(
      systemOneRequestSchema.safeParse({ state: 'x', question, device: 'automatic' }).success,
    ).toBe(false);
  });
  it('requires one image for Box and retains returned coordinates', () => {
    const box = { type: 'box', instructions: 'the entire receipt' };
    expect(systemOneRequestSchema.safeParse({ state: 'receipt', question: box }).success).toBe(
      false,
    );
    expect(
      systemOneRequestSchema.safeParse({ state: '', question: box, images: [image] }).success,
    ).toBe(true);
    const answer = {
      type: 'box',
      box: { left: 0.1, top: 0.2, right: 0.8, bottom: 0.9 },
      found: true,
      confidence: 0.8,
      present: 0.9,
      device: 'cpu',
    };
    expect(systemOneResponseSchema.parse(answer)).toEqual(answer);
    expect(
      systemOneResponseSchema.safeParse({
        ...answer,
        box: { left: 2, top: 0, right: 1, bottom: 1 },
      }).success,
    ).toBe(false);
  });
});
