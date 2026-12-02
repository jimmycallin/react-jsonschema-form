import {
  absentKeywordAllows,
  additionalPropertiesKeyword,
  getMatchingPatternProperties,
} from '../additionalPropertiesUtils.ts';
import { ADDITIONAL_PROPERTY_FLAG, DEPENDENCIES_KEY, GUESSED_TYPE_FLAG, RJSF_REF_CYCLE_KEY } from '../constants.ts';
import { fieldPathFromList } from '../fieldPath.ts';
import getDiscriminatorFieldFromSchema from '../getDiscriminatorFieldFromSchema.ts';
import getRenderedOptionSchema from '../getRenderedOptionSchema.ts';
import getSchemaType from '../getSchemaType.ts';
import getSchemaTypeForValue from '../getSchemaTypeForValue.ts';
import getXxxOfOptions from '../getXxxOfOptions.ts';
import hasSchemaMarker from '../hasSchemaMarker.ts';
import isContainerValue from '../isContainerValue.ts';
import isObject, { isSchemaObject } from '../isObject.ts';
import isWholeValueSelect from '../isWholeValueSelect.ts';
import rendersOwnFieldBesideOption from '../rendersOwnFieldBesideOption.ts';
import setOwn from '../setOwn.ts';
import type {
  FieldPathList,
  FormContextType,
  FormFieldState,
  GenericObjectType,
  RJSFSchema,
  SchemaContext,
  StrictRJSFSchema,
} from '../types.ts';
import { rendersOptionsAsSelect } from './fieldShownOption.ts';
import { closestOption } from './getClosestMatchingOption.ts';
import { getOpenPrefixLength, getRestItemsKeyword } from './getItemSchema.ts';
import nodeOfSchema from './graph/nodeOfSchema.ts';
import { schemaFrom } from './graph/schemaFrom.ts';
import { declaresUnconditionally, scopeOf } from './graph/validationTargets.ts';
import retrieveSchema, { expandRefCycle, getValidationTarget, joinOptionExtraKeys } from './retrieveSchema.ts';

/** Returns true when a form value is considered empty: null/undefined/'', an empty array, or a plain
 * object whose every own value is itself empty (recursive). Scalars like `0` and `false` are not empty.
 *
 * @param value - The value to check
 * @returns - True if the value is considered empty, false otherwise
 * @testSeam Exported for utils' own tests
 */
export function isValueEmpty(value: unknown): boolean {
  if (value == null || value === '') {
    return true;
  }
  if (Array.isArray(value)) {
    return value.length === 0;
  }
  if (isObject(value)) {
    return Object.values(value).every(isValueEmpty);
  }
  return false;
}

/** The filtered data, in the type of the data it was filtered from */
function dataOf<T>(value: unknown): T | undefined;
function dataOf(value: unknown): unknown {
  return value;
}

/** Returns what two fields rendering the same value each kept of it, together: an object both kept takes the keys
 * either kept, and an array the items either kept
 */
function keptByEither(first: unknown, second: unknown): unknown {
  if (isObject(first) && isObject(second)) {
    const kept: GenericObjectType = { ...first };
    for (const [key, value] of Object.entries(second)) {
      setOwn(kept, key, Object.hasOwn(kept, key) ? keptByEither(kept[key], value) : value);
    }
    return kept;
  }
  if (Array.isArray(first) && Array.isArray(second)) {
    return Array.from({ length: Math.max(first.length, second.length) }, (_, i) => keptByEither(first[i], second[i]));
  }
  return first === undefined ? second : first;
}

/** Drops the data no field of the form renders. The walk reads the fields as the form renders them: each level is the
 * schema `retrieveSchema()` retrieves for the data there, with its `$ref`, `allOf`, `if`/`then`/`else` and
 * `dependencies` merged in and the data's extra keys stubbed where its extra-key keywords take them, and a field
 * offering `anyOf`/`oneOf` options is read through the option it shows. So a key is kept exactly where the form renders
 * a field for it. An optional object left holding only empty values (`null`, `undefined`, `''`, or an array or object
 * holding only such values) is dropped; required properties and scalar values are kept.
 *
 * @param context - The `SchemaContext` that will be forwarded to all the APIs
 * @param schema - The schema for which to filter the formData
 * @param [rootSchema] - The root schema, used primarily to look up `$ref`s
 * @param [formData] - The data for the `Form`
 * @param [fieldState] - The option each field shows, so a field offering `anyOf`/`oneOf` options keeps the data its
 *        shown option describes. Without it, the option `getClosestMatchingOption()` picks for the data, as a field
 *        with no selection shows it
 * @returns - The `formData` after omitting extra data, or `undefined` when `formData` is undefined
 */
export default function omitExtraData<
  T = unknown,
  S extends StrictRJSFSchema = RJSFSchema,
  F extends FormContextType = FormContextType,
>(
  context: SchemaContext<S, F>,
  schema: S,
  rootSchema: S = schemaFrom(schema, {}),
  formData?: T,
  fieldState?: FormFieldState<S>,
): T | undefined {
  /** Keeps what the field of `fieldSchema` at `path` renders of `data`, which is dropped as a whole where nothing of
   * it is described, or where it is an optional object holding only empty values. `shownAbove` names the options
   * already shown at the path, so a `$ref` loop of options showing themselves ends
   */
  /** What the object a rendered option's field is a copy of says of its keys: which it declares, and whether its
   * `additionalProperties: false` closes it to the others
   */
  interface Above {
    isDeclared: (key: string) => boolean;
    closed: boolean;
  }

  /** The names the field that kept each object requires of it */
  const requiredOfKept = new WeakMap<object, readonly string[]>();

  function omit(
    fieldSchema: unknown,
    data: unknown,
    path: FieldPathList,
    required: boolean,
    shownAbove: readonly unknown[] = [],
  ): unknown {
    const kept = keep(fieldSchema, data, path, shownAbove);
    if (required || !isObject(kept)) {
      return kept;
    }
    const requiredKeys = new Set(requiredOfKept.get(kept));
    return Object.entries(kept).every(([key, value]) => !requiredKeys.has(key) && isValueEmpty(value))
      ? undefined
      : kept;
  }

  /** `fieldSchema` expanded where the form collapses it as a recursive field: the data it holds is still the field's,
   * and the data is finite, so the walk always expands it
   */
  function expanded(fieldSchema: S): S {
    return hasSchemaMarker(fieldSchema, RJSF_REF_CYCLE_KEY) ? expandRefCycle<S>(fieldSchema, rootSchema) : fieldSchema;
  }

  /** Whether `fieldSchema` is a `$ref` naming a `false` definition, which the form retrieves as `{}` but no value meets */
  function namesFalse(fieldSchema: S): boolean {
    const { graph, node } = nodeOfSchema<S>(fieldSchema, rootSchema);
    const own = graph.node(node);
    const target = own.kind === 'schema' && own.ref !== undefined ? graph.node(own.ref) : undefined;
    return target?.kind === 'boolean' && !target.value;
  }

  /** Keeps what the field of `fieldSchema` renders of `data` */
  function keep(
    fieldSchema: unknown,
    data: unknown,
    path: FieldPathList,
    shownAbove: readonly unknown[],
    above?: Above,
  ): unknown {
    if (data === undefined || fieldSchema === false) {
      return undefined;
    }
    if (!isSchemaObject<S>(fieldSchema)) {
      return data;
    }
    if (namesFalse(fieldSchema)) {
      return undefined;
    }
    // An extra key that an extra-key keyword describing nothing takes is stubbed with the type its data has, and
    // takes that data whole
    if (hasSchemaMarker(fieldSchema, GUESSED_TYPE_FLAG)) {
      return data;
    }
    const field = expanded(fieldSchema);
    const retrieved = retrieveSchema<unknown, S, F>(context, field, rootSchema, data);
    const { not } = retrieved;
    if (not === true || (isObject(not) && Object.keys(not).length === 0)) {
      return undefined;
    }
    // The options of a select are its constants, which leave no branch to keep data by: an `enum` beside a list makes
    // it one, and a list of constants leaves a `oneOf` beside it to be read
    let written: readonly unknown[] | undefined = getXxxOfOptions<S>(retrieved)?.options;
    if (written && rendersOptionsAsSelect<S>(retrieved, written)) {
      const { oneOf } = retrieved;
      written =
        Array.isArray(oneOf) && oneOf !== written && !rendersOptionsAsSelect<S>(retrieved, oneOf) ? oneOf : undefined;
    }
    // A select holds one of its constants as a whole, so an `object` or `array` one has no contents to prune, nor has a
    // container `const`
    if (!written && (isWholeValueSelect<S>(retrieved) || isContainerValue(retrieved.const))) {
      return data;
    }
    let option: S | undefined;
    let optionIndex = -1;
    if (written) {
      const retrieveOption = (each: unknown) =>
        retrieveSchema<unknown, S, F>(
          context,
          isSchemaObject<S>(each) ? each : schemaFrom(rootSchema, {}),
          rootSchema,
          data,
        );
      const discriminator = getDiscriminatorFieldFromSchema<S>(retrieved);
      // The form state is asked about the options as the field retrieves them; without one, an option is picked as a
      // field with no selection picks it, which retrieves only the option it shows
      const index = fieldState
        ? fieldState.selectedOption(fieldPathFromList(path), written.map(retrieveOption), data, discriminator)
        : closestOption<S, F>(context, rootSchema, data, written, -1, discriminator);
      // An index naming no option, as -1 does for none shown, keeps nothing the options describe; a `false` option
      // declares nothing to judge the data by, so it keeps the data as it is
      if (index < 0 || index >= written.length) {
        return undefined;
      }
      if (written[index] === false) {
        return data;
      }
      option = retrieveOption(written[index]);
      optionIndex = index;
      if (!rendersOwnFieldBesideOption<S>(retrieved, option)) {
        const place = getValidationTarget<S>(option, rootSchema).$ref;
        return place !== undefined && shownAbove.includes(place)
          ? data
          : keep(getRenderedOptionSchema<S>(retrieved, option), data, path, [...shownAbove, place], {
              isDeclared: declaredKeys(field, option, isObject(data) ? data : {}, above?.isDeclared),
              closed: above?.closed === true || retrieved.additionalProperties === false,
            });
      }
    }
    const type = Array.isArray(retrieved.type)
      ? getSchemaTypeForValue<S>(retrieved, data)
      : getSchemaType<S>(retrieved);
    if (type !== getSchemaType<S>(retrieved)) {
      return data;
    }
    if (type === 'array') {
      return Array.isArray(data) ? omitItems(retrieved, data, path) : undefined;
    }
    if (type !== 'object') {
      return data;
    }
    if (!isObject(data)) {
      return undefined;
    }
    // An object beside the option it shows renders its own field, its extra keys stubbed with the option's, and the
    // option's field, each keeping the keys it renders
    const own = option
      ? retrieveSchema<unknown, S, F>(context, field, rootSchema, data, false, optionIndex)
      : retrieved;
    const isDeclared = declaredKeys(field, option, data, above?.isDeclared);
    const closed = above?.closed === true || retrieved.additionalProperties === false;
    let ownKept: unknown = omitProperties(own, option, data, path, isDeclared, closed);
    // A `customMergeAllOf` can leave entries unmerged, each describing keys of the object on its own
    for (const entry of Array.isArray(retrieved.allOf) ? retrieved.allOf : []) {
      ownKept = keptByEither(ownKept, keep(entry, data, path, shownAbove, { isDeclared, closed }));
    }
    // The option's field renders from a copy of the object holding what its branches add, so the keys it declares
    // are the object's and the option's
    const kept = option
      ? keptByEither(
          ownKept,
          keep(getRenderedOptionSchema<S>(retrieved, option), data, path, shownAbove, {
            isDeclared: (key) => isDeclared(key) || declaredKeys(option, undefined, data)(key),
            closed,
          }),
        )
      : ownKept;
    if (isObject(kept)) {
      requiredOfKept.set(kept, [...(own.required ?? []), ...(option?.required ?? [])]);
    }
    return kept;
  }

  /** Returns whether the object of `field`, showing `option`, declares a key whatever the data: the object, what its
   * `$ref` names or its `allOf` entries, or a `dependencies` entry the data triggers, the option, or a field above,
   * and not a `then` or `else` branch, as an `additionalProperties: false` beside them reads it (#5194)
   */
  function declaredKeys(
    field: S,
    option: S | undefined,
    data: GenericObjectType,
    declaredAbove?: (key: string) => boolean,
  ): (key: string) => boolean {
    if (declaredAbove) {
      return declaredAbove;
    }
    const { graph, node } = nodeOfSchema<S>(field, rootSchema);
    return (key) =>
      declaresUnconditionally<S>(graph, node, key) ||
      scopeOf<S>(graph, node, 'unconditional').some(({ id }) =>
        graph
          .subschemas(id, DEPENDENCIES_KEY)
          .some(([trigger, entry]) => Object.hasOwn(data, trigger) && declaresUnconditionally<S>(graph, entry, key)),
      ) ||
      Object.hasOwn(option?.properties ?? {}, key);
  }

  /** Keeps the keys of `data` the object field of `own` renders a field for and its extra-key keywords take, each as
   * its field keeps it. Those keywords are the object's joined with those of the `option` shown beside it, as
   * `retrieveSchema()` stubs the extra keys. Where they hold `additionalProperties: false`, a key is kept only where
   * `isDeclared` says the object declares it or a pattern takes it
   */
  function omitProperties(
    own: S,
    option: S | undefined,
    data: GenericObjectType,
    path: FieldPathList,
    isDeclared: (key: string) => boolean,
    closed: boolean,
  ): GenericObjectType {
    const keywords = option ? joinOptionExtraKeys<S>(own, option) : own;
    const extra = absentKeywordAllows<S, F>(context, keywords) ? true : additionalPropertiesKeyword<S>(keywords);
    const byPattern = (key: string) => Object.keys(getMatchingPatternProperties<S>(keywords, key)).length > 0;
    const patternForbids = (key: string) =>
      Object.values(getMatchingPatternProperties<S>(keywords, key)).includes(false);
    const takes = (key: string, property: unknown) =>
      hasSchemaMarker(property, ADDITIONAL_PROPERTY_FLAG)
        ? byPattern(key) || (extra !== undefined && extra !== false)
        : (extra !== false && !closed) || isDeclared(key) || byPattern(key);
    const required = new Set(own.required ?? []);
    const kept: GenericObjectType = {};
    for (const [key, property] of Object.entries(own.properties ?? {})) {
      if (Object.hasOwn(data, key) && !patternForbids(key) && takes(key, property)) {
        const value = omit(property, data[key], [...path, key], required.has(key));
        if (value !== undefined) {
          setOwn(kept, key, value);
        }
      }
    }
    return kept;
  }

  /** Keeps the items of `data` the array field of `arraySchema` renders: those a tuple's positions describe, up to a `false`
   * one, and those after them that its rest-items keyword describes; a list keeps every item, as its `items` keeps it
   */
  function omitItems(arraySchema: S, data: unknown[], path: FieldPathList): unknown[] {
    const { items, prefixItems } = arraySchema;
    const tuple = Array.isArray(prefixItems) ? prefixItems : items;
    if (!Array.isArray(tuple)) {
      return items === undefined ? data : data.map((item, i) => omit(items, item, [...path, i], true));
    }
    const rest = arraySchema[getRestItemsKeyword<S>(arraySchema)];
    const openLength = getOpenPrefixLength<S>(arraySchema);
    const length = !rest || openLength < tuple.length ? Math.min(openLength, data.length) : data.length;
    return data.slice(0, length).map((item, i) => omit(i < tuple.length ? tuple[i] : rest, item, [...path, i], true));
  }

  return dataOf<T>(omit(schema, formData, [], true));
}
