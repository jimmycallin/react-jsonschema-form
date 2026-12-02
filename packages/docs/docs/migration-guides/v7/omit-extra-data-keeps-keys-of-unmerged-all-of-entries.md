---
title: omitExtraData keeps the keys an allOf entry a custom merge leaves unmerged declares
description: "With a `customMergeAllOf` that leaves `allOf` entries unmerged, `omitExtraData()` dropped the keys only an entry declares under an `additionalProperties: false`, and now keeps the keys the form renders for them. Update expected data."
packages: ['@rjsf/core', '@rjsf/utils']
uses: [form-props, utils-api]
schema: [additional-properties]
affects: [data]
---

## Detect

- A `customMergeAllOf` passed to `Form` or to the schema utilities that returns a schema still holding `allOf` entries.
- An object with `additionalProperties: false` beside such an `allOf`, whose entries declare `properties`.

## Change

The form renders a field for each key an unmerged `allOf` entry declares, so `omitExtraData()` keeps the data of those keys. Before, it dropped them under the object's `additionalProperties: false`, losing what the user typed into fields the form showed.

```ts
const schema: RJSFSchema = {
  type: 'object',
  additionalProperties: false,
  properties: { a: { type: 'string' } },
  allOf: [{ properties: { b: { type: 'string' } } }],
};
omitExtraData({ validator, customMergeAllOf: (s) => s }, schema, schema, { a: 'x', b: 'y', z: 1 });
// Before: { a: 'x' }
// After: { a: 'x', b: 'y' }
```

A validator still reads `additionalProperties: false` beside the `allOf` as forbidding `b`. Merge the entries in `customMergeAllOf`, or move their `properties` onto the object, to have the form and the validator agree.

## Verify

- Keys no property, entry or pattern declares are still dropped.
