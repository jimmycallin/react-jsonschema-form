import { deepEquals, deepEqualsUndefinedAsMissing } from '../src/index.ts';

describe('deepEquals()', () => {
  it('compares functions by reference', () => {
    const fn = () => {
      /* empty */
    };
    expect(deepEquals(fn, fn)).toBe(true);
    expect(deepEquals({ foo: { bar: fn } }, { foo: { bar: fn } })).toBe(true);
    expect(
      deepEquals(fn, () => {
        /* empty */
      }),
    ).toBe(false);
    expect(
      deepEquals(
        { foo: fn },
        {
          foo() {
            /* empty */
          },
        },
      ),
    ).toBe(false);
  });

  it('does not stack-overflow on self-referential objects', () => {
    const a: Record<string, unknown> = { foo: 1 };
    a.self = a;
    const b: Record<string, unknown> = { foo: 1 };
    b.self = b;
    expect(() => deepEquals(a, b)).not.toThrow();
    // A value that holds itself equals only itself
    expect(deepEquals(a, b)).toBe(false);
    expect(deepEquals(a, a)).toBe(true);
  });

  it('detects differences in self-referential objects', () => {
    const a: Record<string, unknown> = { foo: 1 };
    a.self = a;
    const b: Record<string, unknown> = { foo: 2 };
    b.self = b;
    expect(deepEquals(a, b)).toBe(false);
  });

  it('does not stack-overflow on mutually-referential objects', () => {
    const a1: Record<string, unknown> = { name: 'a' };
    const a2: Record<string, unknown> = { name: 'b' };
    a1.partner = a2;
    a2.partner = a1;

    const b1: Record<string, unknown> = { name: 'a' };
    const b2: Record<string, unknown> = { name: 'b' };
    b1.partner = b2;
    b2.partner = b1;

    expect(() => deepEquals(a1, b1)).not.toThrow();
    expect(deepEquals(a1, b1)).toBe(false);
    expect(deepEquals(a1, a1)).toBe(true);
  });

  it('does not stack-overflow on cyclic arrays', () => {
    const a: unknown[] = [1];
    a.push(a);
    const b: unknown[] = [1];
    b.push(b);
    expect(() => deepEquals(a, b)).not.toThrow();
    expect(deepEquals(a, b)).toBe(false);
    expect(deepEquals(a, a)).toBe(true);
  });
});

describe('deepEqualsUndefinedAsMissing()', () => {
  it('reads a key holding undefined as missing at any depth', () => {
    expect(deepEqualsUndefinedAsMissing({ a: { b: undefined, c: 1 } }, { a: { c: 1 } })).toBe(true);
    expect(deepEqualsUndefinedAsMissing([{ b: undefined }], [{}])).toBe(true);
    expect(deepEqualsUndefinedAsMissing({ a: { b: undefined, c: 1 } }, { a: { c: 2 } })).toBe(false);
  });
});
