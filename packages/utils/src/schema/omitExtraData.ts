import {
  absentKeywordAllows,
  additionalPropertiesKeyword,
  getMatchingPatternProperties,
} from '../additionalPropertiesUtils.ts';
import {
  ADDITIONAL_PROPERTIES_KEY,
  ADDITIONAL_PROPERTY_FLAG,
  ALL_OF_KEY,
  ANY_OF_KEY,
  DEPENDENCIES_KEY,
  DEPENDENT_REQUIRED_KEY,
  DEPENDENT_SCHEMAS_KEY,
  ELSE_KEY,
  GUESSED_TYPE_FLAG,
  IF_KEY,
  NOT_KEY,
  ONE_OF_KEY,
  PATTERN_PROPERTIES_KEY,
  REF_KEY,
  RJSF_REF_CYCLE_KEY,
  THEN_KEY,
  UNEVALUATED_PROPERTIES_KEY,
} from '../constants.ts';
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
import fieldShownOption, { rendersOptionsAsSelect } from './fieldShownOption.ts';
import { getOpenPrefixLength, getRestItemsKeyword } from './getItemSchema.ts';
import { isHandedOut } from './graph/handedOut.ts';
import nodeOfSchema from './graph/nodeOfSchema.ts';
import { provenanceOf } from './graph/provenance.ts';
import { schemaFrom } from './graph/schemaFrom.ts';
import { declaresUnconditionally, scopeOf } from './graph/validationTargets.ts';
import retrieveSchema, {
  expandRefCycle,
  getValidationTarget,
  retrievesView,
  joinOptionExtraKeys,
} from './retrieveSchema.ts';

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

/** How many views a field keeps to try on the next value before retrieving its own */
const RECENT_VIEWS = 8;

/** The keywords whose presence makes `retrieveSchema()` merge other schemas into a field or stub its data's extra keys */
const MERGING_KEYWORDS = new Set([
  REF_KEY,
  ALL_OF_KEY,
  ANY_OF_KEY,
  ONE_OF_KEY,
  IF_KEY,
  THEN_KEY,
  ELSE_KEY,
  NOT_KEY,
  DEPENDENCIES_KEY,
  DEPENDENT_SCHEMAS_KEY,
  DEPENDENT_REQUIRED_KEY,
  ADDITIONAL_PROPERTIES_KEY,
  PATTERN_PROPERTIES_KEY,
  UNEVALUATED_PROPERTIES_KEY,
]);

/** Whether `schema` holds any of `MERGING_KEYWORDS` */
function mergesAny(schema: object): boolean {
  for (const key in schema) {
    if (MERGING_KEYWORDS.has(key)) {
      return true;
    }
  }
  return false;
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

  /** The views retrieved last for each schema, by the option selected beside it, most recent first, which the rows of a
   * list mostly retrieve again
   */
  const recentViews = new WeakMap<object, Map<number | undefined, S[]>>();

  /** Retrieves `schema` for `data`, as `retrieveSchema()` does, reusing a view retrieved for other data that holds for
   * this data too
   */
  function retrieveFor(subschema: S, data: unknown, selectedOption?: number): S {
    let bySelection = recentViews.get(subschema);
    if (bySelection === undefined) {
      bySelection = new Map();
      recentViews.set(subschema, bySelection);
    }
    const recent = bySelection.get(selectedOption) ?? [];
    const reused = recent.find((view) => retrievesView(view, data));
    if (reused !== undefined) {
      return reused;
    }
    const view = retrieveSchema<unknown, S, F>(context, subschema, rootSchema, data, false, selectedOption);
    bySelection.set(selectedOption, [view, ...recent.slice(0, RECENT_VIEWS - 1)]);
    return view;
  }

  /** The names the field that kept each object requires of it */
  const requiredOfKept = new WeakMap<object, readonly string[]>();
  // The rows of a list share the views of the object and the option it shows, so each pair is joined once
  const joins = new WeakMap<S, WeakMap<S, S>>();
  const joined = (own: S, option: S): S => {
    let byOption = joins.get(own);
    if (byOption === undefined) {
      byOption = new WeakMap();
      joins.set(own, byOption);
    }
    let join = byOption.get(option);
    if (join === undefined) {
      join = joinOptionExtraKeys<S>(own, option);
      byOption.set(option, join);
    }
    return join;
  };

  /** Keeps what the field of `fieldSchema` at the path `parent` and then `key` renders of `data`, dropping an object
   * that isn't `required` where it holds only empty values
   */
  function omit(fieldSchema: unknown, data: unknown, parent: FieldPathList, key: string | number, required: boolean) {
    const kept = walkOf(fieldSchema).keep(data, parent, key);
    return required || !isObject(kept) || !holdsNothing(kept) ? kept : undefined;
  }

  /** Whether the object `kept` holds only empty values under keys the field that kept it doesn't require */
  function holdsNothing(kept: GenericObjectType): boolean {
    const requiredKeys = requiredOfKept.get(kept);
    return Object.entries(kept).every(([key, value]) => isValueEmpty(value) && !requiredKeys?.includes(key));
  }

  const pathAt = (parent: FieldPathList, key?: string | number): FieldPathList =>
    key === undefined ? parent : [...parent, key];

  /** What `keep()` reads of a field's schema alone, once for every value the field holds: the rows of a list share
   * their item's
   */
  interface FieldFacts {
    /** Whether it is a `$ref` naming a `false` definition, which no value meets */
    readonly namesFalse: boolean;
    /** Whether it stubs an extra key with the type the key's data has, which it then takes whole */
    readonly guessed: boolean;
    /** The schema itself where its field renders it as written, which then needs no retrieving */
    readonly asWritten?: S;
    /** The schema, expanded where the form collapses it as a recursive field */
    readonly field: S;
  }
  const fieldFacts = new WeakMap<object, FieldFacts>();

  function factsOf(fieldSchema: S): FieldFacts {
    let facts = fieldFacts.get(fieldSchema);
    if (facts === undefined) {
      const asWritten = rendersAsWritten(fieldSchema);
      facts = {
        namesFalse: !asWritten && namesFalse(fieldSchema),
        guessed: hasSchemaMarker(fieldSchema, GUESSED_TYPE_FLAG),
        asWritten: asWritten ? fieldSchema : undefined,
        field: expanded(fieldSchema),
      };
      fieldFacts.set(fieldSchema, facts);
    }
    return facts;
  }

  /** A view's walk, compiled once for every value its field retrieves it for */
  type Pruner = (data: unknown, parent: FieldPathList, key?: string | number) => unknown;
  const keepsAll: Pruner = (data) => data;
  /** Each retrieved view's walk, with the field it was retrieved for, or none where `keep()` walks it itself */
  const viewPruners = new WeakMap<object, { readonly field: S; readonly pruner?: Pruner }>();

  function prunerOf(view: S, field: S): Pruner | undefined {
    let compiled = viewPruners.get(view);
    if (compiled?.field !== field) {
      compiled = { field, pruner: compileView(view, field) };
      viewPruners.set(view, compiled);
    }
    return compiled.pruner;
  }

  /** Compiles the walk `keep()` makes of the view `view` retrieved for `field`, where it holds no `not`, options, select,
   * tuple, unmerged `allOf` or list of types, which `keep()` walks itself
   */
  function compileView(view: S, field: S): Pruner | undefined {
    if (
      view.not !== undefined ||
      getXxxOfOptions<S>(view) ||
      isWholeValueSelect<S>(view) ||
      isContainerValue(view.const) ||
      Array.isArray(view.type) ||
      Array.isArray(view.allOf)
    ) {
      return undefined;
    }
    const type = getSchemaType<S>(view);
    if (type === 'array') {
      return compileList(view);
    }
    return type === 'object' ? compileObject(view, field) : keepsAll;
  }

  function compileList(view: S): Pruner | undefined {
    const { items, prefixItems } = view;
    if (Array.isArray(prefixItems) || Array.isArray(items) || items === undefined) {
      return undefined;
    }
    const itemWalk = lazyChildWalk(items);
    return (data, parent, key) => {
      if (!Array.isArray(data)) {
        return undefined;
      }
      const item = itemWalk();
      if (item.compiled === keepsAll) {
        return Array.from<unknown>(data);
      }
      const path = pathAt(parent, key);
      return data.map((value, index) => item.keep(value, path, index));
    };
  }

  function compileObject(view: S, field: S): Pruner {
    const extra = absentKeywordAllows<S, F>(context, view) ? true : additionalPropertiesKeyword<S>(view);
    const closed = view.additionalProperties === false;
    const required = view.required ?? [];
    // Whether each key is kept is decided by the view alone, but for a key only the object's declarations take, which
    // a `dependencies` entry the data triggers may declare
    const entries = Object.entries(view.properties ?? {}).flatMap(([key, property]) => {
      const patterns =
        view.patternProperties === undefined ? [] : Object.values(getMatchingPatternProperties<S>(view, key));
      const byPattern = patterns.length > 0;
      const takes = hasSchemaMarker(property, ADDITIONAL_PROPERTY_FLAG)
        ? byPattern || (extra !== undefined && extra !== false)
        : (extra !== false && !closed) || byPattern || 'ifDeclared';
      return patterns.includes(false) || takes === false
        ? []
        : [{ key, takes, optional: !required.includes(key), child: lazyChildWalk(property) }];
    });
    return (data, parent, key) => {
      if (!isObject(data)) {
        return undefined;
      }
      const kept: GenericObjectType = {};
      let path: FieldPathList | undefined;
      let isDeclared: ((name: string) => boolean) | undefined;
      for (const entry of entries) {
        if (
          Object.hasOwn(data, entry.key) &&
          (entry.takes === true || (isDeclared ??= declaredKeys(field, undefined, data))(entry.key))
        ) {
          const own = data[entry.key];
          const child = entry.child();
          const value = child.compiled === keepsAll ? own : child.keep(own, (path ??= pathAt(parent, key)), entry.key);
          if (value !== undefined && !(entry.optional && isObject(value) && holdsNothing(value))) {
            setOwn(kept, entry.key, value);
          }
        }
      }
      if (required.length > 0) {
        requiredOfKept.set(kept, required);
      }
      return kept;
    };
  }

  /** `childWalk()`, resolved on first use, as a schema holding itself is compiled only as deep as its data reaches */
  function lazyChildWalk(fieldSchema: unknown): () => ChildWalk {
    let walk: ChildWalk | undefined;
    return () => {
      walk ??= walkOf(fieldSchema);
      return walk;
    };
  }

  const childWalks = new WeakMap<object, ChildWalk>();

  /** `childWalk()`, once per schema object */
  function walkOf(fieldSchema: unknown): ChildWalk {
    if (!isObject(fieldSchema)) {
      return childWalk(fieldSchema);
    }
    let walk = childWalks.get(fieldSchema);
    if (walk === undefined) {
      walk = childWalk(fieldSchema);
      childWalks.set(fieldSchema, walk);
    }
    return walk;
  }

  interface ChildWalk {
    readonly compiled?: Pruner;
    readonly keep: (data: unknown, parent: FieldPathList, key: string | number) => unknown;
  }

  /** How a compiled walk keeps a child's value: by the child's own compiled walk, resolved once where the child is
   * rendered as written, so a leaf's value is taken as it is, and else as `keep()` keeps it
   */
  function childWalk(fieldSchema: unknown): ChildWalk {
    const facts = isSchemaObject<S>(fieldSchema) ? factsOf(fieldSchema) : undefined;
    const compiled = facts?.asWritten && !facts.guessed ? prunerOf(facts.asWritten, facts.field) : undefined;
    return {
      compiled,
      // Each compiled walk keeps nothing of `undefined`, as `keep()` does
      keep: compiled ?? ((data, parent, key) => keep(fieldSchema, data, parent, key, [])),
    };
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

  /** Whether the field of `fieldSchema` renders it as written, so retrieving it would hand it back unchanged: it has one
   * declaration, which merges nothing in and stubs no extra keys, and it is no option or extra key of a field above.
   * Most fields of a long list are such leaves and plain objects, which then skip building a plan per value
   */
  function rendersAsWritten(fieldSchema: S): boolean {
    if (hasSchemaMarker(fieldSchema, RJSF_REF_CYCLE_KEY) || hasSchemaMarker(fieldSchema, ADDITIONAL_PROPERTY_FLAG)) {
      return false;
    }
    const provenance = provenanceOf<S>(fieldSchema);
    if (provenance) {
      const { seeds, optionOf, declared, stubsOwnExtraKeys, extraKey, graph } = provenance;
      if (!isHandedOut(fieldSchema) || seeds.length !== 1 || optionOf || declared || stubsOwnExtraKeys || extraKey) {
        return false;
      }
      const node = graph.node(seeds[0].node);
      if (node.kind !== 'schema' || mergesAny(node.raw)) {
        return false;
      }
    }
    return !mergesAny(fieldSchema) && !absentKeywordAllows<S, F>(context, fieldSchema);
  }

  /** Keeps what the field of `fieldSchema` at the path `parent` and then `key` renders of `data` */
  function keep(
    fieldSchema: unknown,
    data: unknown,
    parent: FieldPathList,
    key: string | number | undefined,
    shownAbove: readonly unknown[],
    above?: Above,
  ): unknown {
    if (data === undefined || fieldSchema === false) {
      return undefined;
    }
    if (!isSchemaObject<S>(fieldSchema)) {
      return data;
    }
    const { namesFalse: noValue, guessed, asWritten, field } = factsOf(fieldSchema);
    if (noValue) {
      return undefined;
    }
    // An extra key that an extra-key keyword describing nothing takes is stubbed with the type its data has, and
    // takes that data whole
    if (guessed) {
      return data;
    }
    const retrieved = asWritten ?? retrieveFor(field, data);
    const compiled = above === undefined ? prunerOf(retrieved, field) : undefined;
    if (compiled) {
      return compiled(data, parent, key);
    }
    const path = pathAt(parent, key);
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
      const index = fieldShownOption<S, F>(
        context,
        fieldState,
        path,
        retrieved,
        written,
        rootSchema,
        data,
        written,
        (offered) => retrieveFor(offered, data),
      );
      // An index naming no option, as -1 does for none shown, keeps nothing the options describe; a `false` option
      // declares nothing to judge the data by, so it keeps the data as it is
      if (index < 0) {
        return undefined;
      }
      if (written[index] === false) {
        return data;
      }
      const shown = written[index];
      option = isSchemaObject<S>(shown)
        ? retrieveFor(shown, data)
        : retrieveSchema<unknown, S, F>(context, schemaFrom(rootSchema, {}), rootSchema, data);
      optionIndex = index;
      if (!rendersOwnFieldBesideOption<S>(retrieved, option)) {
        const place = getValidationTarget<S>(option, rootSchema).$ref;
        return place !== undefined && shownAbove.includes(place)
          ? data
          : keep(getRenderedOptionSchema<S>(retrieved, option), data, path, undefined, [...shownAbove, place], {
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
    const own = option ? retrieveFor(field, data, optionIndex) : retrieved;
    const isDeclared = declaredKeys(field, option, data, above?.isDeclared);
    const closed = above?.closed === true || retrieved.additionalProperties === false;
    let ownKept: unknown = omitProperties(own, option, data, path, isDeclared, closed);
    // A `customMergeAllOf` can leave entries unmerged, each describing keys of the object on its own
    for (const entry of Array.isArray(retrieved.allOf) ? retrieved.allOf : []) {
      ownKept = keptByEither(ownKept, keep(entry, data, path, undefined, shownAbove, { isDeclared, closed }));
    }
    // The option's field renders from a copy of the object holding what its branches add, so the keys it declares
    // are the object's and the option's
    const kept = option
      ? keptByEither(
          ownKept,
          keep(getRenderedOptionSchema<S>(retrieved, option), data, path, undefined, shownAbove, {
            isDeclared: (name) => isDeclared(name) || declaredKeys(option, undefined, data)(name),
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
    let found: ReturnType<typeof nodeOfSchema<S>> | undefined;
    return (key) => {
      found ??= nodeOfSchema<S>(field, rootSchema);
      const { graph, node } = found;
      return (
        declaresUnconditionally<S>(graph, node, key) ||
        scopeOf<S>(graph, node, 'unconditional').some(({ id }) =>
          graph
            .subschemas(id, DEPENDENCIES_KEY)
            .some(([trigger, entry]) => Object.hasOwn(data, trigger) && declaresUnconditionally<S>(graph, entry, key)),
        ) ||
        Object.hasOwn(option?.properties ?? {}, key)
      );
    };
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
    const keywords = option ? joined(own, option) : own;
    const extra = absentKeywordAllows<S, F>(context, keywords) ? true : additionalPropertiesKeyword<S>(keywords);
    const takes = (key: string, property: unknown, byPattern: boolean) =>
      hasSchemaMarker(property, ADDITIONAL_PROPERTY_FLAG)
        ? byPattern || (extra !== undefined && extra !== false)
        : (extra !== false && !closed) || isDeclared(key) || byPattern;
    const required = new Set(own.required ?? []);
    const kept: GenericObjectType = {};
    for (const [key, property] of Object.entries(own.properties ?? {}).filter(([name]) => Object.hasOwn(data, name))) {
      const patterns = Object.values(getMatchingPatternProperties<S>(keywords, key));
      if (!patterns.includes(false) && takes(key, property, patterns.length > 0)) {
        const value = omit(property, data[key], path, key, required.has(key));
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
      return items === undefined ? data : data.map((item, i) => omit(items, item, path, i, true));
    }
    const rest = arraySchema[getRestItemsKeyword<S>(arraySchema)];
    const openLength = getOpenPrefixLength<S>(arraySchema);
    const length = !rest || openLength < tuple.length ? Math.min(openLength, data.length) : data.length;
    return data.slice(0, length).map((item, i) => omit(i < tuple.length ? tuple[i] : rest, item, path, i, true));
  }

  return dataOf<T>(keep(schema, formData, [], undefined, []));
}
