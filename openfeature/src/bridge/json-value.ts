// GENERATED FILE - DO NOT EDIT.
//
// Copied from the shared sources (@westyx-nexus/sdk-internal v0.23.1), which
// are where this file is written and tested. Editing it here would create a
// second version of the targeting store - the exact problem the shared sources
// exist to prevent - and the integrity job in this repository's pipeline would
// fail.
//
// To change it: edit bridge/json-value.ts in the sdk/internal repository, run
// `node scripts/sync-to-sdks.mjs`, and commit the result in every target.

import type { JsonValue } from '@openfeature/web-sdk';

/** Mirrors `MAX_JSON_DEPTH` in the core's json.ts; the bridge is synced into packages that do not ship the core. */
const MAX_JSON_DEPTH = 64;

/**
 * Converts a losslessly-parsed config value into an OpenFeature `JsonValue`.
 *
 * `parseJsonLossless` yields a `bigint` for an integer a `number` cannot hold
 * exactly, and `JsonValue` has no `bigint` member: returning one produces a
 * value that throws from `JSON.stringify`, so it is not a value the consumer
 * can use. The exact integer is carried as its decimal string instead - the
 * only lossless slot the type has. The scalar number resolution answers
 * `TYPE_MISMATCH` for the same value on purpose: there the caller asked for a
 * `number` and cannot have one, while here the object exists and failing the
 * whole structure over one field would lose the rest of it.
 *
 * Everything else is returned unchanged - a `number` stays a `number`, `null`
 * stays `null` - and a value containing no `bigint` is returned **by
 * identity**, so a config without a large integer costs no allocation on the
 * per-evaluation path. When a copy is made, unconverted children keep their
 * identity too.
 *
 * The function is total over `JSON.parse` output, which is the only shape a
 * config value can have. Anything else - a `Date`, a `Map`, a class instance -
 * is walked as a plain object by its own enumerable string keys, which is a
 * cast, not a conversion.
 */
export function toJsonValue(raw: unknown, depth = 0): JsonValue {
  if (typeof raw === 'bigint') return raw.toString();
  if (raw === null || typeof raw !== 'object') return raw as JsonValue;
  // Bounded so a hostile document fails cleanly rather than with a stack overflow.
  if (depth >= MAX_JSON_DEPTH) {
    throw new RangeError(`nexus: config value nested deeper than ${MAX_JSON_DEPTH} levels`);
  }
  if (Array.isArray(raw)) return convertArray(raw as unknown[], depth + 1);
  return convertObject(raw as Record<string, unknown>, depth + 1);
}

/** The copy is made at the first element that changed, and not before. */
function convertArray(raw: unknown[], depth: number): JsonValue {
  let copy: JsonValue[] | null = null;
  for (let i = 0; i < raw.length; i++) {
    const element: unknown = raw[i];
    const converted = toJsonValue(element, depth);
    if (copy) {
      copy.push(converted);
    } else if (converted !== element) {
      copy = raw.slice(0, i) as JsonValue[];
      copy.push(converted);
    }
  }
  return (copy ?? raw) as JsonValue;
}

/** The copy is made at the first value that changed, and not before. */
function convertObject(record: Record<string, unknown>, depth: number): JsonValue {
  let copy: Record<string, JsonValue> | null = null;
  for (const key of Object.keys(record)) {
    const value = record[key];
    const converted = toJsonValue(value, depth);
    if (copy) {
      copy[key] = converted;
    } else if (converted !== value) {
      copy = { ...record } as Record<string, JsonValue>;
      copy[key] = converted;
    }
  }
  return (copy ?? record) as JsonValue;
}
