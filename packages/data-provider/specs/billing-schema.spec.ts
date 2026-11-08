import { billingSchema } from '../src/config';

describe('billingSchema.returnOrigin', () => {
  const parse = (returnOrigin?: string) => billingSchema.safeParse({ enabled: true, returnOrigin });

  it('accepts an https origin and keeps it unset otherwise', () => {
    expect(parse('https://pay.example.com')).toMatchObject({
      success: true,
      data: { returnOrigin: 'https://pay.example.com' },
    });
    expect(parse()).toMatchObject({ success: true, data: { returnOrigin: undefined } });
  });

  it.each([
    'http://pay.example.com',
    'https://pay.example.com/',
    'https://pay.example.com/x',
    'pay.example.com',
    '',
  ])('refuses %p, so a return URL can only be an https origin', (value) => {
    expect(parse(value).success).toBe(false);
  });
});
