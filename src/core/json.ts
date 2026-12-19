// GENERATED FILE - DO NOT EDIT.
//
// Copied from the shared sources (@westyx-nexus/sdk-internal v0.23.1), which
// are where this file is written and tested. Editing it here would create a
// second version of the client - the exact problem the shared sources
// exist to prevent - and the integrity job in this repository's pipeline would
// fail.
//
// To change it: edit src/json.ts in the sdk/internal repository, run
// `node scripts/sync-to-sdks.mjs`, and commit the result in every target.

/**
 * Lossless JSON decoding.
 *
 * `JSON.parse` maps every number onto an IEEE-754 double, so an integer above
 * 2^53 - an order id, an amount in minor units, a nanosecond timestamp - comes
 * back silently altered: `9007199254740993` parses as `9007199254740992`. The
 * SDK hands config values straight to the application, so a value that arrives
 * wrong is indistinguishable from one the operator set wrong.
 *
 * The fix is deliberately narrow. Only an integer literal a double cannot
 * round-trip is promoted to `bigint`; everything inside the safe range stays a
 * `number`, so consuming arithmetic is untouched. Making every number a
 * `bigint` would be uniform and would break every consumer that multiplies.
 *
 * The boundary is the safe range rather than the representable one: 2^53 is
 * representable exactly but shares its double with 2^53 + 1, so a value that
 * arrives as 2^53 cannot be shown to have been sent as 2^53.
 *
 * Two decoding paths exist because JSON source-text access (the `context.source`
 * argument to a reviver) is not available on every browser engine the SDKs
 * support. Where it is available it is used directly; where it is not, number
 * literals are located with a JSON-aware scan and marked before parsing. Both
 * paths produce identical output and are both covered by the test suite.
 */

/**
 * Whether the engine passes source text to a `JSON.parse` reviver.
 * Probed once - the answer cannot change at runtime.
 */
export const HAS_JSON_SOURCE_ACCESS: boolean = (() => {
  try {
    let seen: unknown;
    const probe = function (_key: string, value: unknown, context?: { source?: string }): unknown {
      seen = context?.source;
      return value;
    };
    JSON.parse('1', probe);
    return seen === '1';
  } catch {
    return false;
  }
})();

const INTEGER_LITERAL = /^-?\d+$/;

/** Longest integer literal promoted to `bigint`: `BigInt()` on megabytes of digits freezes the main thread. */
export const MAX_INTEGER_DIGITS = 1000;

/** Deepest nesting a config value may have; see `toJsonValue`. */
export const MAX_JSON_DEPTH = 64;

/** A literal is promoted only when the double cannot round-trip it. */
function needsBigInt(literal: string, parsed: number): boolean {
  return INTEGER_LITERAL.test(literal) && !Number.isSafeInteger(parsed);
}

function toBigInt(literal: string): bigint {
  const digits = literal.startsWith('-') ? literal.length - 1 : literal.length;
  if (digits > MAX_INTEGER_DIGITS) {
    throw new SyntaxError(`nexus: integer literal longer than ${MAX_INTEGER_DIGITS} digits`);
  }
  return BigInt(literal);
}

/*
 * The scanner's markers are escape-immune by construction. A decoded JSON string can begin with
 * U+0000 or U+0001 only if its literal begins with the escape `\u0000` or `\u0001` (a raw control
 * character is not valid JSON), so the scan sees every such value. It prefixes each one with one
 * more `\u0000`, and writes an unsafe integer as a string starting with U+0001. The reviver then
 * strips one leading U+0000 or revives a U+0001 string as a `bigint`, and no document string can
 * be mistaken for either.
 */
const NUL = String.fromCodePoint(0);
const BIGINT_TAG = String.fromCodePoint(1);
const NUL_ESCAPE = String.raw`\u0000`;
const BIGINT_TAG_ESCAPE = String.raw`\u0001`;

/**
 * The index just past the string literal that starts at `start`.
 *
 * An unterminated literal returns the end of the text; the parse that follows
 * is what rejects it, and rejecting it twice would only move the error.
 */
function endOfString(text: string, start: number): number {
  let index = start + 1;
  while (index < text.length) {
    const ch = text.charAt(index);
    if (ch === '\\') {
      index += 2;
      continue;
    }
    index += 1;
    if (ch === '"') break;
  }
  return index;
}

function endOfDigits(text: string, from: number): number {
  let end = from;
  while (end < text.length) {
    const ch = text.charAt(end);
    if (ch < '0' || ch > '9') break;
    end += 1;
  }
  return end;
}

/** Every character a number literal may continue with, once it is not an integer. */
const NUMBER_TAIL = '0123456789.eE+-';

function endOfNumberTail(text: string, from: number): number {
  let end = from;
  while (end < text.length && NUMBER_TAIL.includes(text.charAt(end))) end += 1;
  return end;
}

/** One number literal, rewritten if it needs to be, and where to continue from. */
function takeNumber(text: string, start: number): { emit: string; next: number } {
  const afterSign = text.charAt(start) === '-' ? start + 1 : start;
  const end = endOfDigits(text, afterSign);
  const following = text.charAt(end);
  const literal = text.slice(start, end);

  // RFC 8259 forbids leading zeros. Left verbatim, the literal fails JSON.parse exactly as it does natively.
  const leadingZero = end - afterSign > 1 && text.charAt(afterSign) === '0';
  const isPlainInteger = following === '' || !'.eE'.includes(following);
  if (!leadingZero && isPlainInteger && needsBigInt(literal, Number(literal))) {
    const digits = end - afterSign;
    if (digits > MAX_INTEGER_DIGITS) {
      throw new SyntaxError(`nexus: integer literal longer than ${MAX_INTEGER_DIGITS} digits`);
    }
    return { emit: `"${BIGINT_TAG_ESCAPE}${literal}"`, next: end };
  }

  // A fraction or an exponent, so not an integer and not promotable. Consume it
  // verbatim rather than re-examining its digits as a fresh literal.
  const tail = endOfNumberTail(text, end);
  return { emit: text.slice(start, tail), next: tail };
}

/** Whether the next non-whitespace character after `from` is the `:` that makes a string a key. */
function isKeyAt(text: string, from: number): boolean {
  let index = from;
  while (index < text.length && ' \t\n\r'.includes(text.charAt(index))) index += 1;
  return text.charAt(index) === ':';
}

/**
 * Locates every number literal that sits outside a string and cannot survive as
 * a double, and rewrites it into a marked string.
 */
function markUnsafeIntegers(text: string): string {
  // charAt is used throughout rather than indexing: it returns an empty string
  // past the end, so the scan needs no bounds test at every step.
  let out = '';
  let index = 0;

  while (index < text.length) {
    const ch = text.charAt(index);

    if (ch === '"') {
      const end = endOfString(text, index);
      const literal = text.slice(index, end);
      const escapeAhead = literal.slice(1, 7);
      if ((escapeAhead === NUL_ESCAPE || escapeAhead === BIGINT_TAG_ESCAPE) && !isKeyAt(text, end)) {
        out += `"${NUL_ESCAPE}${literal.slice(1)}`;
      } else {
        out += literal;
      }
      index = end;
      continue;
    }

    // A number literal can only begin at '-' or a digit; JSON has no bare
    // identifiers, so nothing else out here can be mistaken for one.
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const { emit, next } = takeNumber(text, index);
      out += emit;
      index = next;
      continue;
    }

    out += ch;
    index += 1;
  }

  return out;
}

function reviveMarked(_key: string, value: unknown): unknown {
  if (typeof value !== 'string' || value === '') return value;
  if (value.startsWith(NUL)) return value.slice(1);
  if (value.startsWith(BIGINT_TAG)) return toBigInt(value.slice(1));
  return value;
}

/**
 * Parses JSON, promoting integers that a double cannot represent exactly to
 * `bigint` and leaving every other value untouched.
 *
 * @throws {SyntaxError} When the text is not valid JSON.
 */
export function parseJsonLossless(text: string): unknown {
  if (HAS_JSON_SOURCE_ACCESS) {
    const reviver = function (
      _key: string,
      value: unknown,
      context?: { source?: string },
    ): unknown {
      if (typeof value === 'number' && typeof context?.source === 'string') {
        if (needsBigInt(context.source, value)) return toBigInt(context.source);
      }
      return value;
    };
    return JSON.parse(text, reviver);
  }
  return parseJsonLosslessViaScan(text);
}

/**
 * The scanner path, which is what an engine without JSON source-text access
 * takes. Exported so the test suite can exercise it on every engine rather than
 * only where it happens to be the default.
 *
 * @internal
 */
export function parseJsonLosslessViaScan(text: string): unknown {
  return JSON.parse(markUnsafeIntegers(text), reviveMarked);
}

/**
 * Serializes a JSON-compatible value to RFC 8259 JSON, emitting `bigint` values as bare integer
 * literals without relying on `JSON.rawJSON` (which Hermes may omit).
 */
export function stringifyJsonLossless(value: unknown): string {
  return stringifyLosslessValue(value, 0);
}

const MAX_STRINGIFY_DEPTH = MAX_JSON_DEPTH + 4;

function isOmittedJsonValue(value: unknown): boolean {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

function stringifyLosslessNumber(value: number): string {
  if (!Number.isFinite(value)) return 'null';
  const str = String(value);
  // Avoid emitting an out-of-safe-range number as a bare integer literal, which
  // `parseJsonLossless` would promote to `bigint` on round-trip.
  if (Number.isInteger(value) && !Number.isSafeInteger(value) && INTEGER_LITERAL.test(str)) {
    return `${str}.0`;
  }
  return str;
}

function stringifyLosslessArray(value: readonly unknown[], depth: number): string {
  const items: string[] = [];
  for (const item of value) {
    items.push(isOmittedJsonValue(item) ? 'null' : stringifyLosslessValue(item, depth + 1));
  }
  return `[${items.join(',')}]`;
}

function stringifyLosslessObject(value: Record<string, unknown>, depth: number): string {
  const pairs: string[] = [];
  for (const [key, entry] of Object.entries(value)) {
    if (isOmittedJsonValue(entry)) continue;
    pairs.push(`${JSON.stringify(key)}:${stringifyLosslessValue(entry, depth + 1)}`);
  }
  return `{${pairs.join(',')}}`;
}

function stringifyLosslessValue(value: unknown, depth: number): string {
  if (depth > MAX_STRINGIFY_DEPTH) {
    throw new RangeError(`nexus: value nested deeper than ${MAX_STRINGIFY_DEPTH} levels`);
  }
  if (value === null) return 'null';
  switch (typeof value) {
    case 'bigint':
      return value.toString();
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      return stringifyLosslessNumber(value);
    case 'string':
      return JSON.stringify(value);
    case 'object':
      return Array.isArray(value)
        ? stringifyLosslessArray(value, depth)
        : stringifyLosslessObject(value as Record<string, unknown>, depth);
    default:
      return 'null';
  }
}
