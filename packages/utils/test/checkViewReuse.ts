import type { FormContextType, RJSFSchema, StrictRJSFSchema } from '../src/index.ts';
/** Whether a retrieval is being made again with the views cache out of the way, see `retrieveSchema()` below */
let fresh = false;

/** Whether `value` is what the views cache of `retrieveSchema.ts` keeps for a field: the views with their plans */
function isKeptViews(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every((entry: unknown) => typeof entry === 'object' && entry !== null && 'plan' in entry && 'holds' in entry)
  );
}

/** Returns `value` without the keys, string or symbol, holding `undefined`, which `toEqual()` reads as absent only for a
 * string key, so that a marker left `undefined` reads as no marker, as every reader of it reads it
 */
function definedOnly(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(definedOnly);
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  const copy: Record<PropertyKey, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    const entry: unknown = Reflect.get(value, key);
    if (entry !== undefined) {
      copy[key] = definedOnly(entry);
    }
  }
  return copy;
}

// The views cache hands a view out again wherever the reads its plan recorded come out the same. Every read a build makes
// has to go through `PlanBuilder.read()` for that to hold, which nothing but a test can check, so every retrieval the
// tests make is made a second time with the views cache neither read nor written, and the two views have to be equal
vi.mock(import('../src/schema/graph/keyedMemo.ts'), async (importOriginal) => {
  const { default: KeyedMemo } = await importOriginal();
  class FreshWhenAsked<V> extends KeyedMemo<V> {
    override peek(keys: readonly unknown[]): V | undefined {
      const value = super.peek(keys);
      return fresh && isKeptViews(value) ? undefined : value;
    }

    override set(keys: readonly unknown[], value: V): void {
      if (!(fresh && isKeptViews(value))) {
        super.set(keys, value);
      }
    }
  }
  return { default: FreshWhenAsked };
});

vi.mock(import('../src/schema/retrieveSchema.ts'), async (importOriginal) => {
  const actual = await importOriginal();
  const retrieve = actual.default;
  function retrieveChecked<
    T = unknown,
    S extends StrictRJSFSchema = RJSFSchema,
    F extends FormContextType = FormContextType,
  >(...args: Parameters<typeof retrieve<T, S, F>>): S {
    const [{ validator, customMergeAllOf }] = args;
    // A test validator answering from a scripted list answers a second retrieval differently, and a mocked merge
    // counted by its test would count it twice
    const answersInTurn: unknown = Reflect.get(validator, 'answersInTurn');
    const repeatable =
      !(typeof answersInTurn === 'function' && answersInTurn.call(validator) === true) &&
      !vi.isMockFunction(customMergeAllOf);
    const view = retrieve(...args);
    if (!fresh && repeatable) {
      fresh = true;
      try {
        expect(definedOnly(retrieve(...args))).toEqual(definedOnly(view));
      } finally {
        fresh = false;
      }
    }
    return view;
  }
  return { ...actual, default: retrieveChecked };
});
