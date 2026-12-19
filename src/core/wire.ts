// GENERATED FILE - DO NOT EDIT.
//
// Copied from the shared sources (@westyx-nexus/sdk-internal v0.23.1), which
// are where this file is written and tested. Editing it here would create a
// second version of the client - the exact problem the shared sources
// exist to prevent - and the integrity job in this repository's pipeline would
// fail.
//
// To change it: edit src/wire.ts in the sdk/internal repository, run
// `node scripts/sync-to-sdks.mjs`, and commit the result in every target.

import { NexusError } from './errors';
import { MAX_JSON_DEPTH } from './json';

/** A config entry as the sync delivers it; `value` is deeply frozen. */
export interface ConfigEntry {
  readonly value: unknown;
  readonly source: string;
}

export interface FlagEntry {
  readonly is_active: boolean;
  readonly source: string;
}

/** A resource the server reported it did not deliver, and why. Never carries a value. */
export interface NexusSyncError {
  readonly code: string;
  readonly resourceType: string;
  readonly key: string;
  readonly secret?: string;
  readonly detail: string;
}

/** At most this many omissions are kept from one payload. */
export const MAX_SYNC_ERRORS = 100;
/** Each omission field is cut to this many characters. */
export const MAX_SYNC_ERROR_FIELD = 256;

export const SERVICE_KINDS: ReadonlySet<string> = new Set(['frontend', 'backend', 'shared']);
const KEY_TYPE_PK = 'pk';

/** What one `/v1/sync` payload decodes to, before it becomes a snapshot. */
export interface DecodedSync {
  readonly keyType: string;
  readonly kind: string;
  readonly configs: ReadonlyMap<string, ConfigEntry>;
  readonly flags: ReadonlyMap<string, FlagEntry>;
  readonly errors: readonly NexusSyncError[];
  /** Keys of malformed entries that were dropped, for one warning per payload. */
  readonly dropped: readonly string[];
  /** The payload carried secrets, which a browser client never keeps. */
  readonly secretsDiscarded: boolean;
}

/**
 * Validates a `/v1/sync` payload and builds immutable maps from it.
 *
 * A malformed root or a malformed `configs` / `flags` member fails the whole sync, so the previous
 * snapshot keeps serving; a single malformed entry is dropped, which reads as an absent key.
 */
export function decodeSyncPayload(raw: unknown, previousKind: string): DecodedSync {
  if (!isPlainObject(raw)) throw new NexusError('nexus: sync response is not an object');
  const {
    errors: rawErrors,
    configs: rawConfigs,
    flags: rawFlags,
    service_kind: serviceKind,
    key_type: keyType,
    secrets,
  } = raw;

  const dropped: string[] = [];
  const errors: NexusSyncError[] = decodeErrors(rawErrors);
  const configs = decodeConfigs(rawConfigs, dropped, errors);
  const flags = decodeFlags(rawFlags, dropped);

  const kind = typeof serviceKind === 'string' && SERVICE_KINDS.has(serviceKind) ? serviceKind : previousKind;

  return {
    // A browser client asserted a `wxp_` key at construction, so an absent `key_type` can only be a public one.
    keyType: typeof keyType === 'string' && keyType !== '' ? keyType : KEY_TYPE_PK,
    kind,
    configs,
    flags,
    errors: Object.freeze(errors),
    dropped,
    secretsDiscarded: isPlainObject(secrets) && Object.keys(secrets).length > 0,
  };
}

/** Valid config entries, frozen; a malformed one is dropped, one nested too deep becomes a sync error. */
function decodeConfigs(
  rawConfigs: unknown,
  dropped: string[],
  errors: NexusSyncError[],
): Map<string, ConfigEntry> {
  const configs = new Map<string, ConfigEntry>();
  for (const [key, entry] of entriesOf(rawConfigs, 'configs')) {
    if (!isConfigEntry(entry)) {
      dropped.push(key);
      continue;
    }
    const { value, source } = entry;
    if (deepFreeze(value)) {
      configs.set(key, Object.freeze({ value, source }));
    } else if (errors.length < MAX_SYNC_ERRORS) {
      errors.push(tooDeep(key));
    }
  }
  return configs;
}

/** A config entry has a `value` (any JSON, `null` included) and a string `source`. */
function isConfigEntry(entry: unknown): entry is { value: unknown; source: string } {
  if (!isPlainObject(entry) || !('value' in entry)) return false;
  const { source } = entry;
  return typeof source === 'string';
}

function tooDeep(key: string): NexusSyncError {
  return Object.freeze({
    code: 'config_too_deep',
    resourceType: 'config',
    key: cut(key),
    detail: `config "${cut(key)}" was not delivered: nested deeper than ${MAX_JSON_DEPTH} levels`,
  });
}

/** Valid flag entries, frozen; a malformed one is dropped. */
function decodeFlags(rawFlags: unknown, dropped: string[]): Map<string, FlagEntry> {
  const flags = new Map<string, FlagEntry>();
  for (const [key, entry] of entriesOf(rawFlags, 'flags')) {
    const { is_active: isActive, source } = isPlainObject(entry) ? entry : {};
    if (typeof isActive !== 'boolean' || typeof source !== 'string') {
      dropped.push(key);
      continue;
    }
    flags.set(key, Object.freeze({ is_active: isActive, source }));
  }
  return flags;
}

/** The boolean results of an `evaluate-ab` response, on a null-prototype object. */
export function decodeEvaluateResults(raw: unknown): Record<string, boolean> {
  if (!isPlainObject(raw)) throw new NexusError('nexus: evaluate-ab response is not an object');
  const { results: rawResults } = raw;
  const results = rawResults ?? {};
  if (!isPlainObject(results)) throw new NexusError('nexus: evaluate-ab response is not an object');
  const out = Object.create(null) as Record<string, boolean>;
  for (const [key, value] of Object.entries(results)) {
    if (typeof value === 'boolean') out[key] = value;
  }
  return out;
}

/** Freezes a JSON value in place; `false`, leaving it partly frozen, when it nests deeper than allowed. */
export function deepFreeze(value: unknown, depth = 0): boolean {
  if (value === null || typeof value !== 'object') return true;
  if (depth >= MAX_JSON_DEPTH) return false;
  for (const child of Object.values(value)) {
    if (!deepFreeze(child, depth + 1)) return false;
  }
  Object.freeze(value);
  return true;
}

function decodeErrors(raw: unknown): NexusSyncError[] {
  if (!Array.isArray(raw)) return [];
  const out: NexusSyncError[] = [];
  for (const entry of raw) {
    if (out.length >= MAX_SYNC_ERRORS) break;
    if (!isPlainObject(entry)) continue;
    const { code, resource_type: resourceType, key, secret, detail } = entry;
    if (typeof code !== 'string' || typeof resourceType !== 'string' || typeof key !== 'string') continue;
    out.push(
      Object.freeze({
        code: cut(code),
        resourceType: cut(resourceType),
        key: cut(key),
        ...(typeof secret === 'string' && secret !== '' ? { secret: cut(secret) } : {}),
        detail: typeof detail === 'string' ? cut(detail) : '',
      }),
    );
  }
  return out;
}

/** The entries of a `configs` / `flags` member: absent or `null` is empty, anything not an object is fatal. */
function entriesOf(member: unknown, field: string): [string, unknown][] {
  if (member === undefined || member === null) return [];
  if (!isPlainObject(member)) throw new NexusError(`nexus: sync response has a malformed ${field}`);
  return Object.entries(member);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cut(text: string): string {
  return text.length > MAX_SYNC_ERROR_FIELD ? text.slice(0, MAX_SYNC_ERROR_FIELD) : text;
}
