import isPlainObject from './isPlainObject.ts';
import replaceEqualDeep from './replaceEqualDeep.ts';

/** Whether `a` and `b` are deeply equal: `replaceEqualDeep()` hands `a` back exactly when nothing in `b` differs from
 * it, so equality is one structural-sharing walk compared by reference. Plain objects, arrays, `Date`s and React
 * elements compare by value; functions and any other object compare by reference, and a value that contains itself
 * equals only itself.
 *
 * @param a - The first element to compare
 * @param b - The second element to compare
 * @returns - True if the `a` and `b` are deeply equal, false otherwise
 */
export default function deepEquals(a: unknown, b: unknown): boolean {
  return Object.is(replaceEqualDeep(a, b), a);
}

/** `value` without the plain-object keys holding `undefined`, at any depth; `value` itself when it has none. A value
 * met again inside itself (`within`) is kept as it is, since `deepEquals()` sees such a value as equal only to itself.
 */
function withoutUndefined(value: unknown, within: unknown[] = []): unknown {
  if (within.includes(value) || (!Array.isArray(value) && !isPlainObject(value))) {
    return value;
  }
  const inner = [...within, value];
  if (Array.isArray(value)) {
    const items = value.map((item) => withoutUndefined(item, inner));
    return items.every((item, index) => Object.is(item, value[index])) ? value : items;
  }
  let copy: Record<string, unknown> | undefined;
  for (const [key, member] of Object.entries(value)) {
    const kept = withoutUndefined(member, inner);
    if (kept === undefined || !Object.is(kept, member)) {
      copy ??= { ...value };
      if (kept === undefined) {
        delete copy[key];
      } else {
        copy[key] = kept;
      }
    }
  }
  return copy ?? value;
}

/** `deepEquals()` for which a key that is missing reads as one holding `undefined`, whichever object lacks it and at
 * any depth
 *
 * @param a - The first element to compare
 * @param b - The second element to compare
 * @returns - True if the `a` and `b` are deeply equal, false otherwise
 */
export function deepEqualsUndefinedAsMissing(a: unknown, b: unknown): boolean {
  return deepEquals(withoutUndefined(a), withoutUndefined(b));
}
