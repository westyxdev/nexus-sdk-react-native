// GENERATED FILE - DO NOT EDIT.
//
// Copied from the shared sources (@westyx-nexus/sdk-internal v0.25.0), which
// are where this file is written and tested. Editing it here would create a
// second version of the client - the exact problem the shared sources
// exist to prevent - and the integrity job in this repository's pipeline would
// fail.
//
// To change it: edit src/client.ts in the sdk/internal repository, run
// `node scripts/sync-to-sdks.mjs`, and commit the result in every target.

import { type AuthSource, withRenewal } from './auth';
import { clampTimerMs, exponentialBackoffMs, jitter } from './backoff';
import {
  type NexusCoreConfig,
  type ResolvedConfig,
  isDevOrigin,
  isDevSessionConfig,
  isLoopbackHost,
  resolveConfig,
  resolveRequestTimeoutMs,
} from './config';
import { DevSessionAuth, type DevSessionOptions, fetchDevSession } from './dev-session';
import {
  NexusApiError,
  NexusBillingError,
  NexusClosedError,
  NexusConfigError,
  NexusDevSessionError,
  NexusEnvironmentDisabledError,
  NexusError,
  NexusInitError,
  NexusNotFoundError,
  NexusQuarantinedError,
  NexusResponseTooLargeError,
  NexusServerError,
  NexusServiceLockedError,
  NexusTimeoutError,
  NexusUnauthorizedError,
} from './errors';
import {
  FALLBACK_REASON_ENVIRONMENT_DISABLED,
  FALLBACK_REASON_MAX_ERRORS,
  FALLBACK_REASON_RATE_LIMITED,
  FALLBACK_REASON_SERVICE_LOCKED,
  FALLBACK_REASON_TRANSPORT,
  type NexusStreamObserver,
} from './observer';
import {
  apiErrorFor,
  HEADER_ETAG,
  HEADER_IF_NONE_MATCH,
  HEADER_RETRY_AFTER,
  HEADER_SDK,
  fetchAndRead,
  fetchWithTimeout,
  parseRetryAfterMs,
  readBodyText,
  readErrorSnippet,
  throwForStatus,
  tryParseQuarantine,
  untilAborted,
} from './http';
import { parseJsonLossless, stringifyJsonLossless } from './json';
import { SseLineParser } from './sse';
import {
  type ConfigEntry,
  type FlagEntry,
  type NexusSyncError,
  SERVICE_KINDS,
  decodeEvaluateResults,
  decodeSyncPayload,
  deepFreeze,
} from './wire';

export type { ConfigEntry, FlagEntry, NexusSyncError } from './wire';

// ── Constants ────────────────────────────────────────────────────────────────

/** Consecutive stream failures before the SDK leans on polling. */
const MAX_STREAM_ERRORS = 3;
/** Minimum effective TTL while the live stream is delivering updates. */
const SSE_ACTIVE_TTL_MS = 60_000;
/** How long the SDK waits between refreshes while the tenant is in arrears. */
const BILLING_RETRY_INTERVAL_MS = 5 * 60_000;
/** One attempt per window after a refusal that retrying cannot fix by itself: a revoked key, a lockdown. */
export const HALT_RETRY_INTERVAL_MS = 300_000;
/** A stream must stay up this long before its failure counters reset, so a flapping proxy cannot loop. */
export const STREAM_HEALTHY_MS = 30_000;
/**
 * Cap on the undelimited stream buffer, in UTF-16 code units. Exceeding it means
 * the peer sent no newline for that long, so it is not speaking SSE.
 */
const STREAM_BUFFER_LIMIT_CHARS = 65_536;
/** A single chunk larger than this is refused before it is decoded into memory. */
const STREAM_CHUNK_LIMIT_BYTES = 1_048_576;

/** Sent ahead of a Developer WIF session's expiry: renew, then reconnect on the new credential. */
const SSE_AUTH_EXPIRING = 'auth_expiring';
/** A renewal that hands back a near-expiry credential must not turn each reconnect into another one. */
const AUTH_EXPIRING_COOLDOWN_MS = 60_000;

const SSE_EVENT_TYPES: ReadonlySet<string> = new Set([
  'resync',
  'config.created',
  'config.updated',
  'config.deleted',
  'flag.created',
  'flag.updated',
  'flag.toggled',
  'flag.deleted',
]);

/** Stable message, so it can be grouped and searched for. */
const MSG_STREAM_NEVER_CONNECTED =
  'nexus: live updates could not be established - values refresh on the TTL only. ' +
  'In a browser this is usually the stream request being blocked: check that the ' +
  'backend allows this origin and the headers the request carries.';

// ── Snapshot ─────────────────────────────────────────────────────────────────

/** An immutable snapshot of everything the service exposes to this client. */
export interface SyncSnapshot {
  readonly keyType: string;
  readonly kind: string;
  readonly configs: ReadonlyMap<string, ConfigEntry>;
  readonly flags: ReadonlyMap<string, FlagEntry>;
  /** What the server reported it left out; kept across a 304. */
  readonly errors: readonly NexusSyncError[];
  readonly syncedAt: number;
  readonly etag: string;
}

/** Portable JSON representation of a `SyncSnapshot` (omits `errors` and never carries credentials). */
export interface SerializedSnapshot {
  readonly version: 1;
  readonly configs: Record<string, ConfigEntry>;
  readonly flags: Record<string, FlagEntry>;
  readonly etag: string;
  readonly syncedAt: number;
  readonly keyType: string;
  readonly kind: string;
}

const SNAPSHOT_SCHEMA_VERSION = 1;
/** Printable ASCII only (no CR/LF/control chars) so a persisted ETag can never break `If-None-Match`. */
const VALID_ETAG = /^[\x20-\x7e]{0,1024}$/;

/** Serializes a snapshot losslessly (preserving `bigint` values) for offline storage. */
export function serializeSnapshot(snapshot: SyncSnapshot): string {
  const configs = Object.create(null) as Record<string, ConfigEntry>;
  for (const [key, entry] of snapshot.configs) {
    configs[key] = { value: entry.value, source: entry.source };
  }
  const flags = Object.create(null) as Record<string, FlagEntry>;
  for (const [key, entry] of snapshot.flags) {
    flags[key] = { is_active: entry.is_active, source: entry.source };
  }
  const payload: SerializedSnapshot = {
    version: SNAPSHOT_SCHEMA_VERSION,
    configs,
    flags,
    etag: snapshot.etag,
    syncedAt: snapshot.syncedAt,
    keyType: snapshot.keyType,
    kind: snapshot.kind,
  };
  return stringifyJsonLossless(payload);
}

/**
 * Restores a serialized snapshot, validating schema version and every entry.
 * Returns `null` on any malformed, corrupt, or incompatible input.
 */
export function deserializeSnapshot(raw: string): SyncSnapshot | null {
  if (typeof raw !== 'string' || raw === '') return null;
  const parsed = parseSnapshotObject(raw);
  if (!parsed) return null;

  const meta = parseSnapshotMeta(parsed);
  if (!meta) return null;

  const { configs: rawConfigs, flags: rawFlags } = parsed;
  const configs = parseSerializedConfigs(rawConfigs);
  const flags = parseSerializedFlags(rawFlags);
  if (!configs || !flags) return null;

  return {
    keyType: meta.keyType,
    kind: meta.kind,
    configs,
    flags,
    errors: Object.freeze([]),
    syncedAt: Math.min(meta.syncedAt, Date.now()),
    etag: meta.etag,
  };
}

function parseSnapshotObject(raw: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = parseJsonLossless(raw);
  } catch {
    return null;
  }
  return isPlainRecord(parsed) ? parsed : null;
}

function parseSnapshotMeta(
  parsed: Record<string, unknown>,
): { etag: string; syncedAt: number; keyType: string; kind: string } | null {
  const { version, etag, syncedAt, keyType, kind } = parsed;
  if (version !== SNAPSHOT_SCHEMA_VERSION) return null;
  if (typeof etag !== 'string' || !VALID_ETAG.test(etag)) return null;
  if (typeof syncedAt !== 'number' || !Number.isFinite(syncedAt) || syncedAt < 0) return null;
  if (typeof keyType !== 'string' || keyType === '') return null;
  if (typeof kind !== 'string' || (kind !== '' && !SERVICE_KINDS.has(kind))) return null;
  return { etag, syncedAt, keyType, kind };
}

function parseSerializedConfigs(rawConfigs: unknown): Map<string, ConfigEntry> | null {
  if (!isPlainRecord(rawConfigs)) return null;
  const configs = new Map<string, ConfigEntry>();
  for (const [key, entry] of Object.entries(rawConfigs)) {
    if (!isPlainRecord(entry) || !('value' in entry)) return null;
    const { value, source } = entry;
    if (typeof source !== 'string' || !deepFreeze(value)) return null;
    configs.set(key, Object.freeze({ value, source }));
  }
  return configs;
}

function parseSerializedFlags(rawFlags: unknown): Map<string, FlagEntry> | null {
  if (!isPlainRecord(rawFlags)) return null;
  const flags = new Map<string, FlagEntry>();
  for (const [key, entry] of Object.entries(rawFlags)) {
    if (!isPlainRecord(entry)) return null;
    const { is_active: isActive, source } = entry;
    if (typeof isActive !== 'boolean' || typeof source !== 'string') return null;
    flags.set(key, Object.freeze({ is_active: isActive, source }));
  }
  return flags;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Called whenever anything a consumer can observe has changed. */
export type NexusChangeListener = () => void;

/**
 * The stream's connection state, as reported by `streamState`.
 *
 * `'polling'` means the SDK has stopped attempting the live stream for a while
 * and is relying on the TTL refresh instead. That refresh is driven by reads,
 * not by a timer - see the class documentation - so in this state a client
 * nobody reads from does not fetch.
 */
export type NexusStreamState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'polling';

/** Overall sync connectivity state derived from server refusals and transport failures. */
export type NexusConnectionState = 'online' | 'offline' | 'degraded';

/** Why the client has stopped refreshing on its own; cleared by the next successful sync. */
export type NexusHaltReason =
  | 'unauthorized'
  | 'not_found'
  | 'tenant_deleted'
  | 'forbidden'
  | 'bad_request'
  | 'dev_session'
  | 'service_locked';

// ── Core client ──────────────────────────────────────────────────────────────

/**
 * The framework-agnostic Nexus browser client.
 *
 * Angular, React and Vue each subclass this to add their own reactivity; the
 * cache, the sync loop, the stream lifecycle, the error mapping and the timer
 * bookkeeping live here once, so the three SDKs cannot drift apart in
 * behaviour.
 *
 * # Freshening is read-driven
 *
 * The cache is refreshed from two places and no others: an event delivered by
 * the live stream, and a read whose snapshot has aged past the TTL. There is no
 * timer that refreshes on its own. A client nobody reads from and whose stream
 * is not connected therefore does not fetch, however long it is left running.
 *
 * This is a guarantee, not an accident: the cost is paid by the caller that
 * needs the value, and an idle tab makes no requests. It has one consequence
 * worth stating. A wrapper that *memoises* the read - a framework's derived
 * reactive value, a caching selector - satisfies later reads from its own
 * memory without calling in here, so the TTL stops being consulted. A wrapper
 * built on top of this class has to re-read on each evaluation, or drive its
 * own invalidation from `subscribe`.
 */
export class NexusCoreClient {
  protected readonly resolved: ResolvedConfig;
  private snapshot: SyncSnapshot;
  private closed = false;
  /** Aborted by `close()`, so an in-flight sync or evaluate-ab stops reading at once. */
  private readonly lifetime = new AbortController();

  /**
   * Coalescing: the single in-flight refresh, shared by every caller.
   *
   * At most one runs at a time, which is what makes out-of-order application
   * impossible rather than merely unlikely - a second response cannot exist
   * while the first is outstanding, so no sequence number is needed to order
   * them.
   */
  private inFlight: Promise<void> | null = null;
  /** An event that arrived while a refresh was running - run exactly one more. */
  private refreshRequested = false;

  /**
   * Counts replacements of the snapshot's *contents*, so a listener can tell a
   * configuration change from everything else it is called for.
   *
   * `subscribe` also fires for a stream state transition and for the billing and
   * quarantine flags, which is what a status indicator needs; anything acting on
   * the *configuration* needs this narrower question instead.
   *
   * A 304 does not count: it means the snapshot in hand is current.
   */
  private snapshotRevisionValue = 0;

  private billingOverdueFlag = false;
  private billingRetryAfter = 0;
  private environmentDisabledUntil = 0;
  private quarantineUntil: Date | null = null;
  private haltReasonValue: NexusHaltReason | null = null;
  private haltRetryAfter = 0;
  private lastSyncErrorValue: Error | null = null;
  private lastSyncRefused = false;
  private syncRetryAfter = 0;

  private syncAttempt = 0;
  private syncRetryTimer: ReturnType<typeof setTimeout> | undefined;

  private streamController: AbortController | null = null;
  private streamFailedAttempts = 0;
  private streamStateValue: NexusStreamState = 'idle';
  private streamReconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private streamHealthyTimer: ReturnType<typeof setTimeout> | undefined;
  private cooldownTimer: ReturnType<typeof setTimeout> | undefined;
  private cooldownAttempts = 0;
  private streamEverConnected = false;
  private lastAuthExpiringAt = Number.NEGATIVE_INFINITY;
  private streamUnavailableAnnounced = false;

  private readonly listeners = new Set<NexusChangeListener>();

  protected constructor(resolved: ResolvedConfig, initialSnapshot: SyncSnapshot) {
    this.resolved = resolved;
    this.snapshot = initialSnapshot;
  }

  // ── Construction ──────────────────────────────────────────────────────────

  /**
   * Validates the configuration and performs the blocking initial sync.
   *
   * Subclasses call this from their own `create()` and pass the result to their
   * constructor.
   *
   * A config with neither `baseUrl` nor `apiKey` takes both the endpoint and the credential from
   * the developer session the dev server proxies; that is possible only in a browser.
   *
   * `signal` belongs to the host: aborting it (a destroyed injector, an unmounted component)
   * cancels the developer-session fetch and the initial sync. It has no effect once this resolves.
   *
   * @throws {NexusConfigError} On any invalid configuration option.
   * @throws {NexusClosedError} When `signal` aborted before the initial sync completed.
   * @throws {NexusInitError} When the initial sync cannot be completed.
   */
  protected static async bootstrap(
    config: NexusCoreConfig,
    auth?: AuthSource,
    signal?: AbortSignal,
    devSessionOptions?: DevSessionOptions,
  ): Promise<{ resolved: ResolvedConfig; snapshot: SyncSnapshot }> {
    if (auth === undefined && isDevSessionConfig(config)) {
      return NexusCoreClient.bootstrapDevSession(config, signal, devSessionOptions);
    }
    const resolved = resolveConfig(config, auth);
    if (hostAborted(signal)) throw new NexusClosedError();
    return NexusCoreClient.initialSync(resolved, signal);
  }

  /**
   * Validates the configuration and pairs it with a pre-loaded snapshot without issuing a network
   * request. Requires explicit `baseUrl` and `apiKey` (or `auth`); keyless developer sessions are
   * not supported for hydration. Subclasses own storage key scoping per endpoint and credential.
   */
  protected static hydrate(
    config: NexusCoreConfig,
    snapshot: SyncSnapshot,
    auth?: AuthSource,
  ): { resolved: ResolvedConfig; snapshot: SyncSnapshot } {
    const resolved = resolveConfig(config, auth);
    return { resolved, snapshot };
  }

  private static async bootstrapDevSession(
    config: NexusCoreConfig,
    signal: AbortSignal | undefined,
    devSessionOptions?: DevSessionOptions,
  ): Promise<{ resolved: ResolvedConfig; snapshot: SyncSnapshot }> {
    let origin: string | undefined;
    if (devSessionOptions !== undefined) {
      const allowNonBrowser: unknown = devSessionOptions.allowNonBrowser;
      if (allowNonBrowser !== true) {
        throw new NexusConfigError(
          'baseUrl',
          'non-browser developer sessions require explicit dev mode (allowNonBrowser: true) - set baseUrl and apiKey',
        );
      }
      if (!isDevOrigin(devSessionOptions.origin)) {
        throw new NexusConfigError(
          'baseUrl',
          'dev session origin must be http(s) on loopback, 10.0.2.2, RFC1918, or .local without userinfo, path, query, or fragment',
          '(redacted)',
        );
      }
      origin = new URL(devSessionOptions.origin.trim()).origin;
    } else {
      if (!hasBrowserGlobals()) {
        throw new NexusConfigError(
          'baseUrl',
          'neither baseUrl nor apiKey is set, and the developer session is available only in a ' +
            'browser - pass both on the server',
        );
      }
      // A production build with blank settings must not trust whatever its own origin serves at the broker path.
      const hostname = (globalThis as { location?: { hostname?: unknown } }).location?.hostname;
      if (typeof hostname !== 'string' || !isLoopbackHost(hostname)) {
        throw new NexusConfigError(
          'baseUrl',
          'the developer session is available only on a loopback origin - set baseUrl and apiKey',
        );
      }
    }
    const timeoutMs = resolveRequestTimeoutMs(config);
    if (hostAborted(signal)) throw new NexusClosedError();
    let auth: DevSessionAuth;
    try {
      auth = new DevSessionAuth(
        await fetchDevSession(timeoutMs, signal, config.fetch, origin),
        timeoutMs,
        config.fetch,
        origin,
      );
    } catch (err) {
      if (err instanceof NexusClosedError) throw err;
      throw new NexusInitError(err);
    }
    return NexusCoreClient.initialSync(resolveConfig({ ...config, baseUrl: auth.endpoint }, auth), signal);
  }

  private static async initialSync(
    resolved: ResolvedConfig,
    signal: AbortSignal | undefined,
  ): Promise<{ resolved: ResolvedConfig; snapshot: SyncSnapshot }> {
    try {
      const snapshot = await fetchSnapshot(resolved, null, signal ?? new AbortController().signal, '');
      // A response read without a body stream does not race the signal, so an abort can land after it.
      if (hostAborted(signal)) throw new NexusClosedError();
      if (snapshot === null) {
        // 304 requires a prior ETag, and there is none on the first call.
        throw new NexusError('nexus: server replied 304 to a request carrying no ETag');
      }
      resolved.logger.info('nexus: client ready', {
        key_type: snapshot.keyType,
        kind: snapshot.kind || null,
        ttl_ms: resolved.ttlMs,
        configs: snapshot.configs.size,
        flags: snapshot.flags.size,
        config_keys: startupNames(snapshot.configs.keys()),
        flag_keys: startupNames(snapshot.flags.keys()),
      });
      reportOmissions(resolved, [], snapshot.errors);
      return { resolved, snapshot };
    } catch (err) {
      // The host went away; nothing failed that the application needs to hear about.
      if (hostAborted(signal)) {
        resolved.logger.debug('nexus: initial sync cancelled by the host');
        throw new NexusClosedError();
      }
      resolved.logger.error('nexus: initial sync failed', { cause: err });
      throw new NexusInitError(err);
    }
  }

  // ── Reads ─────────────────────────────────────────────────────────────────

  /** The resolved value of a config key, or `undefined` when absent. */
  getConfig(key: string): unknown {
    this.ensureFresh();
    return this.snapshot.configs.get(key)?.value;
  }

  /** The resolved value of a config key, cast to `T`. */
  getConfigAs<T>(key: string): T | undefined {
    return this.getConfig(key) as T | undefined;
  }

  /** The `is_active` state of a flag, or `defaultValue` when absent. */
  getFlag(key: string, defaultValue = false): boolean {
    this.ensureFresh();
    return this.snapshot.flags.get(key)?.is_active ?? defaultValue;
  }

  /**
   * Whether the service defines this flag at all.
   *
   * `getFlag` cannot answer it: a flag that is off and a flag that does not
   * exist both come back as the caller's default, so a misspelt key is
   * indistinguishable from a deliberate `false`. Anything that has to tell the
   * two apart - an OpenFeature provider reporting `FLAG_NOT_FOUND`, a
   * diagnostic screen - asks this first.
   */
  hasFlag(key: string): boolean {
    this.ensureFresh();
    return this.snapshot.flags.has(key);
  }

  /**
   * Every flag key the current snapshot holds.
   *
   * The keys rather than the whole map, because that is what the callers need:
   * a targeted evaluation sends the key list to `evaluate-ab` and reads the
   * booleans back from the response, so materialising a boolean per flag here
   * would be built and discarded.
   */
  getFlagKeys(): string[] {
    this.ensureFresh();
    return [...this.snapshot.flags.keys()];
  }

  /** The key type the server reported: `"pk"` or `"sk"`. */
  get detectedKeyType(): string {
    return this.snapshot.keyType;
  }

  /** The service kind the server reported: `"backend"`, `"frontend"` or `""`. */
  get kind(): string {
    return this.snapshot.kind;
  }

  /**
   * What the server reported it left out of the last payload - a config whose secret reference did
   * not resolve, for one. Never carries a value. Kept across a 304.
   */
  get syncErrors(): readonly NexusSyncError[] {
    return this.snapshot.errors;
  }

  /** The timestamp of the last successful sync. */
  get syncedAt(): Date {
    return new Date(this.snapshot.syncedAt);
  }

  /** Serializes the current snapshot losslessly for offline persistence (never contains credentials). */
  exportSnapshotString(): string {
    return serializeSnapshot(this.snapshot);
  }

  /**
   * How many times the snapshot's contents have been replaced.
   *
   * Compare it across two `subscribe` notifications to tell whether the
   * configuration actually changed: a stream state transition, a billing flag and
   * a 304 all leave it where it was. Only the number's *changes* carry meaning -
   * its absolute value is an implementation detail.
   */
  get snapshotRevision(): number {
    return this.snapshotRevisionValue;
  }

  /**
   * `true` while the server is answering HTTP 402.
   *
   * Reads keep being served from the last snapshot; background refresh slows to
   * one attempt every five minutes rather than stopping, so the client recovers
   * on its own once the invoice is settled.
   */
  get billingOverdue(): boolean {
    return this.billingOverdueFlag;
  }

  /** Why background refresh has stopped, or `null`; one attempt per halt window still runs. */
  get haltReason(): NexusHaltReason | null {
    return this.haltReasonValue;
  }

  /** `true` while the service is under emergency lockdown (HTTP 423). */
  get serviceLocked(): boolean {
    return this.haltReasonValue === 'service_locked';
  }

  /** `true` while the project has switched this service's environment off. */
  get environmentDisabled(): boolean {
    return Date.now() < this.environmentDisabledUntil;
  }

  /** `true` while reads are served from a snapshot the client cannot currently refresh. */
  get degraded(): boolean {
    const now = Date.now();
    return (
      this.haltReasonValue !== null ||
      this.billingOverdueFlag ||
      now < this.environmentDisabledUntil ||
      (this.quarantineUntil !== null && now < this.quarantineUntil.getTime())
    );
  }

  /** The most recent transport, timeout, 5xx, oversized, or invalid-JSON sync error, or `null`. */
  get lastSyncError(): Error | null {
    return this.lastSyncErrorValue;
  }

  /** Overall sync connectivity state (`'degraded'` for server refusals, `'offline'` for transport failures). */
  get connectionState(): NexusConnectionState {
    if (this.degraded || this.lastSyncRefused) return 'degraded';
    if (this.lastSyncErrorValue !== null) return 'offline';
    return 'online';
  }

  /** The moment the current quarantine expires, or `null` when not quarantined. */
  get quarantinedUntil(): Date | null {
    return this.quarantineUntil;
  }

  /** `true` while the live stream is connected. */
  get streamConnected(): boolean {
    return this.streamStateValue === 'connected';
  }

  /** The stream's current lifecycle state. */
  get streamState(): NexusStreamState {
    return this.streamStateValue;
  }

  /** `true` once `close()` has been called. */
  get isClosed(): boolean {
    return this.closed;
  }

  // ── Subscription ──────────────────────────────────────────────────────────

  /**
   * Registers a listener called whenever anything observable changes - a new
   * snapshot, a stream state transition, or the billing or quarantine flag.
   *
   * A status indicator bound only to snapshot replacement shows the wrong state
   * for as long as nothing else happens to sync, which is exactly when the
   * indicator matters.
   *
   * @returns An unsubscribe function.
   */
  subscribe(listener: NexusChangeListener): () => void {
    if (this.closed) return () => undefined;
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // ── Sync ──────────────────────────────────────────────────────────────────

  /**
   * Refreshes the cache from `GET /v1/sync`.
   *
   * Concurrent calls share one request: an event burst, a TTL expiry and a
   * manual call arriving together produce a single round trip, and responses
   * can never be applied out of order.
   *
   * @throws {NexusClosedError} When the client has been closed.
   */
  async sync(): Promise<void> {
    if (this.closed) throw new NexusClosedError();
    await this.refresh(true);
  }

  /**
   * The coalesced refresh. `propagate` decides whether a failure is thrown to
   * the caller (an explicit `sync()`) or absorbed (a background refresh).
   */
  private refresh(propagate: boolean): Promise<void> {
    if (this.inFlight) {
      // Something already asked; make sure one more runs afterwards so an event
      // that arrived mid-flight is not lost.
      this.refreshRequested = true;
      return propagate ? this.inFlight : this.inFlight.catch(() => undefined);
    }

    // A queued refresh follows only a success: after a failure it would bypass the backoff it just armed.
    const settled = (succeeded: boolean): void => {
      this.inFlight = null;
      const queued = this.refreshRequested;
      this.refreshRequested = false;
      if (succeeded && queued && !this.closed) void this.refresh(false).catch(() => undefined);
    };
    const run = this.runSync().then(
      () => {
        settled(true);
      },
      (err: unknown) => {
        settled(false);
        throw err;
      },
    );

    this.inFlight = run;
    return propagate ? run : run.catch(() => undefined);
  }

  private async runSync(): Promise<void> {
    const current = this.snapshot;
    let next: SyncSnapshot | null;

    try {
      next = await fetchSnapshot(this.resolved, current.etag, this.lifetime.signal, current.kind);
    } catch (err) {
      this.handleSyncFailure(err);
      throw err;
    }

    if (this.closed) return;

    // Clear the transient states a successful answer resolves. A 304 is a
    // successful answer: it says "your snapshot is current", which is the
    // ordinary reply whenever nothing has changed. Treating it as anything less
    // leaves the recovery paths with nothing to trigger them.
    this.syncAttempt = 0;
    this.clearTimer('syncRetryTimer');
    this.billingOverdueFlag = false;
    this.billingRetryAfter = 0;
    this.environmentDisabledUntil = 0;
    this.quarantineUntil = null;
    this.haltReasonValue = null;
    this.haltRetryAfter = 0;
    this.lastSyncErrorValue = null;
    this.lastSyncRefused = false;
    this.syncRetryAfter = 0;

    if (next === null) {
      this.snapshot = { ...current, syncedAt: Date.now() };
      this.resolved.logger.debug('nexus: sync not modified - cache retained', { status: 304 });
      this.onSnapshotReplaced();
      this.notifyListeners();
      return;
    }

    reportOmissions(this.resolved, current.errors, next.errors);
    this.snapshot = next;
    this.snapshotRevisionValue += 1;
    this.resolved.logger.debug('nexus: sync applied', {
      configs: next.configs.size,
      flags: next.flags.size,
      key_type: next.keyType,
      kind: next.kind || null,
    });
    this.onSnapshotReplaced();
    this.notifyListeners();
  }

  private handleSyncFailure(err: unknown): void {
    if (this.closed) return;

    if (err instanceof NexusBillingError) {
      this.billingOverdueFlag = true;
      this.billingRetryAfter = Date.now() + BILLING_RETRY_INTERVAL_MS;
      this.lastSyncErrorValue = null;
      this.lastSyncRefused = true;
      this.resolved.logger.warn('nexus: sync refused - payment required', {
        status: 402,
        retry_in_ms: BILLING_RETRY_INTERVAL_MS,
      });
      this.notifyListeners();
      return;
    }

    if (err instanceof NexusEnvironmentDisabledError) {
      // Retrying cannot succeed until someone switches the environment on.
      this.environmentDisabledUntil = Date.now() + BILLING_RETRY_INTERVAL_MS;
      this.lastSyncErrorValue = null;
      this.lastSyncRefused = true;
      this.resolved.logger.warn('nexus: sync refused - environment switched off', {
        status: 403,
        code: err.code,
        retry_in_ms: BILLING_RETRY_INTERVAL_MS,
      });
      this.notifyListeners();
      return;
    }

    if (err instanceof NexusQuarantinedError) {
      this.quarantineUntil = err.expiresAt;
      this.lastSyncErrorValue = null;
      this.lastSyncRefused = true;
      this.resolved.logger.warn('nexus: sync refused - quarantined', {
        reason: err.reason,
        expires_at: err.expiresAt.toISOString(),
      });
      this.dispatchObserver((o) => o.onQuarantined?.(err.reason, err.expiresAt));
      this.notifyListeners();
      return;
    }

    const halt = haltReasonFor(err);
    if (halt !== null) {
      this.recordHalt(halt, err);
      return;
    }

    if (err instanceof NexusResponseTooLargeError) {
      this.lastSyncErrorValue = err;
      this.lastSyncRefused = false;
      this.syncRetryAfter = Date.now() + HALT_RETRY_INTERVAL_MS;
      this.resolved.logger.error('nexus: sync failed - not retrying', { cause: err });
      this.notifyListeners();
      return;
    }

    // Everything else is transport: `fetch` rejects with a plain `TypeError` for
    // a name-resolution failure, a refused connection, an offline device and a
    // cross-origin rejection, so a retry schedule that recognised only the
    // SDK's own error classes covered every failure except the common one.
    this.scheduleSyncRetry(err);
  }

  /** Schedules the next sync attempt on the backoff schedule, with jitter. */
  private scheduleSyncRetry(err: unknown): void {
    const isRefusal =
      (err instanceof NexusApiError || err instanceof NexusServerError) &&
      err.status >= 400 &&
      err.status < 500;
    if (isRefusal) {
      this.lastSyncRefused = true;
      this.lastSyncErrorValue = null;
    } else {
      this.lastSyncRefused = false;
      this.lastSyncErrorValue = normalizeSyncError(err);
    }
    this.syncAttempt += 1;
    const serverAsked = err instanceof NexusServerError ? err.retryAfterMs : null;
    const delay = serverAsked ?? jitter(exponentialBackoffMs(this.syncAttempt));
    this.syncRetryAfter = Date.now() + delay;

    this.resolved.logger.warn('nexus: sync failed - retrying', {
      status: err instanceof NexusServerError ? err.status : undefined,
      attempt: this.syncAttempt,
      retry_in_ms: delay,
      honoured_retry_after: serverAsked !== null,
      cause: err,
    });
    this.dispatchObserver((o) => o.onFallback?.(FALLBACK_REASON_TRANSPORT));
    this.notifyListeners();
    if (this.closed) return;

    this.clearTimer('syncRetryTimer');
    this.syncRetryTimer = setTimeout(() => {
      this.syncRetryTimer = undefined;
      if (this.closed) return;
      void this.refresh(false);
    }, clampTimerMs(delay));
  }

  private isRefreshHeld(now: number): boolean {
    if (this.quarantineUntil && now < this.quarantineUntil.getTime()) return true;
    if (this.billingOverdueFlag && now < this.billingRetryAfter) return true;
    if (now < this.environmentDisabledUntil) return true;
    if (now < this.haltRetryAfter) return true;
    if (now < this.syncRetryAfter) return true;
    return false;
  }

  /**
   * Fires a coalesced, non-throwing background refresh unless the client is closed or held
   * (quarantine, billing overdue, environment disabled, halt window, sync retry backoff, or
   * oversized-response hold).
   */
  protected triggerBackgroundRefresh(): void {
    if (this.closed || this.inFlight !== null) return;
    if (this.isRefreshHeld(Date.now())) return;
    void this.refresh(false);
  }

  /**
   * Starts a background refresh when the cache has aged past its TTL.
   *
   * Never blocks: the caller is served the current snapshot either way. This is
   * the only path that ages the cache out, so a read is what keeps it fresh -
   * see the class documentation.
   */
  private ensureFresh(): void {
    if (this.closed || this.inFlight !== null) return;

    const now = Date.now();
    if (this.isRefreshHeld(now)) return;

    const effectiveTtl =
      this.streamStateValue === 'connected'
        ? Math.max(this.resolved.ttlMs, SSE_ACTIVE_TTL_MS)
        : this.resolved.ttlMs;

    if (now - this.snapshot.syncedAt < effectiveTtl) return;

    void this.refresh(false);
  }

  // ── Stream ────────────────────────────────────────────────────────────────

  /**
   * Opens the live update stream. Idempotent, and a no-op in an environment
   * that cannot hold one open (server-side rendering, prerendering).
   */
  connectStream(): void {
    if (this.closed) return;
    if (!this.isStreamingSupported()) {
      this.resolved.logger.debug('nexus: live updates unavailable in this environment');
      return;
    }
    if (this.streamController || this.streamReconnectTimer || this.cooldownTimer) return;
    this.openStream();
  }

  /**
   * Closes the live update stream and cancels its reconnection timers. The
   * client keeps serving reads and keeps refreshing on the TTL.
   */
  disconnectStream(): void {
    const wasConnected = this.streamStateValue === 'connected';
    const controller = this.streamController;
    this.streamController = null;
    this.clearTimer('streamReconnectTimer');
    this.clearTimer('cooldownTimer');
    this.clearTimer('streamHealthyTimer');
    this.streamFailedAttempts = 0;
    this.cooldownAttempts = 0;
    this.setStreamState('idle');
    controller?.abort();
    if (wasConnected) this.dispatchObserver((o) => o.onDisconnected?.(null));
  }

  /**
   * Releases everything the client holds: the stream, every timer, and every
   * listener. Final - a refresh already in flight cannot re-arm anything after
   * this returns, and further calls to `sync()` throw.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.lifetime.abort();
    this.disconnectStream();
    this.clearTimer('syncRetryTimer');
    this.clearTimer('streamHealthyTimer');
    this.refreshRequested = false;
    this.listeners.clear();
    this.resolved.logger.debug('nexus: client closed');
  }

  private openStream(): void {
    const hold = this.streamHoldUntil() - Date.now();
    if (hold > 0) {
      this.scheduleReconnect(hold);
      return;
    }
    const controller = new AbortController();
    this.streamController = controller;
    this.setStreamState(this.streamFailedAttempts > 0 ? 'reconnecting' : 'connecting');
    this.notifyListeners();

    void this.runStream(controller).catch((err: unknown) => {
      if (controller.signal.aborted || this.closed) return;
      this.resolved.logger.error('nexus: stream failed unexpectedly', { cause: err });
      this.streamController = null;
      this.setStreamState('idle');
      this.afterStreamEnded(err);
    });
  }

  private async runStream(controller: AbortController, renewed = false): Promise<void> {
    const signal = controller.signal;
    // Per attempt, so the idle deadline can tear down the connection without looking like a deliberate abort.
    const attempt = new AbortController();
    const relay = (): void => {
      attempt.abort();
    };
    signal.addEventListener('abort', relay, { once: true });
    try {
      await this.runStreamAttempt(controller, attempt, renewed);
    } finally {
      signal.removeEventListener('abort', relay);
      attempt.abort();
    }
  }

  private async runStreamAttempt(
    controller: AbortController,
    attempt: AbortController,
    renewed: boolean,
  ): Promise<void> {
    const signal = controller.signal;
    let response: Response;

    try {
      response = await fetchWithTimeout(
        this.resolved.streamUrl,
        {
          method: 'GET',
          // Only what the server needs. Every non-safelisted name here has to
          // appear in the deployment's Access-Control-Allow-Headers or a browser
          // discards the request after the preflight; the response's own
          // `Cache-Control: no-cache` is what keeps the stream uncached, so
          // sending it on the request too buys nothing and can only fail.
          headers: {
            ...(await this.resolved.auth.headers()),
            ...(this.resolved.sdkHeader !== undefined
              ? { [HEADER_SDK]: this.resolved.sdkHeader }
              : {}),
            Accept: 'text/event-stream',
          },
          // Credentials travel on this request: never follow a redirect to an
          // endpoint the caller did not address.
          redirect: 'error',
        },
        this.resolved.streamConnectTimeoutMs,
        'stream',
        attempt.signal,
        this.resolved.fetch,
      );
    } catch (err) {
      if (signal.aborted || this.closed) return;
      this.streamController = null;
      this.setStreamState('idle');
      const halt = haltReasonFor(err);
      if (halt !== null) {
        this.recordHalt(halt, err);
        this.holdStream();
        return;
      }
      this.dispatchObserver((o) => o.onFallback?.(FALLBACK_REASON_TRANSPORT));
      this.afterStreamEnded(err);
      return;
    }

    if (signal.aborted || this.closed) return;

    if (response.status === 401 && !renewed) {
      await this.renewStream(controller, response);
      return;
    }

    if (response.status === 429) {
      await this.handleStreamRateLimited(controller, response);
      return;
    }

    if (response.status >= 400 || !response.body) {
      await this.handleStreamRefusal(controller, response);
      return;
    }

    // WHATWG HTML 9.2.2: anything but text/event-stream fails the connection, as a proxy's HTML page would.
    const contentType = (response.headers.get('Content-Type') ?? '').toLowerCase();
    if (!contentType.includes('text/event-stream')) {
      await response.body.cancel().catch(() => undefined);
      this.streamController = null;
      this.setStreamState('idle');
      this.dispatchObserver((o) => o.onFallback?.(FALLBACK_REASON_TRANSPORT));
      this.afterStreamEnded(new NexusError(`nexus: stream answered ${contentType || 'no content type'}`));
      return;
    }

    // Connected. The strike counters clear only once the stream has proven itself healthy.
    this.clearTimer('streamHealthyTimer');
    this.streamHealthyTimer = setTimeout(() => {
      this.streamHealthyTimer = undefined;
      this.streamFailedAttempts = 0;
      this.cooldownAttempts = 0;
    }, STREAM_HEALTHY_MS);
    this.streamEverConnected = true;
    this.setStreamState('connected');
    this.notifyListeners();
    this.dispatchObserver((o) => o.onConnected?.());

    let endCause: unknown = null;
    try {
      await this.readStreamBody(response.body, signal, attempt);
    } catch (err) {
      endCause = err;
    }

    this.clearTimer('streamHealthyTimer');
    if (signal.aborted || this.closed) return;

    this.streamController = null;
    this.setStreamState('idle');
    this.notifyListeners();
    this.dispatchObserver((o) => o.onDisconnected?.(endCause));
    this.afterStreamEnded(endCause ?? new NexusError('nexus: stream closed by the server'));
  }

  /** A 401 on the stream connect: renew the credential once and reconnect, else halt. */
  private async renewStream(controller: AbortController, response: Response): Promise<void> {
    const signal = controller.signal;
    await this.readStreamError(response, signal);
    if (signal.aborted || this.closed) return;
    let renewed = false;
    let failure: unknown = new NexusError('nexus: stream returned HTTP 401');
    try {
      renewed = await this.resolved.auth.renew();
    } catch (err) {
      failure = err;
    }
    if (signal.aborted || this.closed) return;
    if (renewed) {
      await this.runStream(controller, true);
      return;
    }
    this.streamController = null;
    this.setStreamState('idle');
    this.recordHalt(haltReasonFor(failure) ?? 'unauthorized', failure);
    this.holdStream();
  }

  /**
   * Reads a refused stream's error body under the connect deadline: the header deadline has
   * already lapsed, and a stalled body would otherwise hold the stream in `connecting` forever.
   */
  private async readStreamError(response: Response, signal: AbortSignal): Promise<string> {
    const deadline = new AbortController();
    const timer = setTimeout(() => {
      deadline.abort();
    }, clampTimerMs(this.resolved.streamConnectTimeoutMs));
    const relay = (): void => {
      deadline.abort();
    };
    if (signal.aborted) relay();
    else signal.addEventListener('abort', relay, { once: true });
    try {
      return await readErrorSnippet(response, deadline.signal);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', relay);
    }
  }

  /** A 429 on the stream connect: honour a quarantine or Retry-After, else fall back to polling. */
  private async handleStreamRateLimited(controller: AbortController, response: Response): Promise<void> {
    const body = await this.readStreamError(response, controller.signal);
    // A disconnect during the read is the caller's decision; nothing may be rescheduled behind it.
    if (controller.signal.aborted || this.closed) return;
    this.streamController = null;
    this.setStreamState('idle');
    const quarantine = tryParseQuarantine(body);

    if (quarantine) {
      // A quarantine is the server telling us exactly how long to stay away.
      // It is not a transport failure, so it does not count as a strike.
      this.quarantineUntil = quarantine.expiresAt;
      this.resolved.logger.warn('nexus: stream refused - quarantined', {
        reason: quarantine.reason,
        expires_at: quarantine.expiresAt.toISOString(),
      });
      this.dispatchObserver((o) => o.onQuarantined?.(quarantine.reason, quarantine.expiresAt));
      this.notifyListeners();
      // Already clamped to [5 s, 24 h] by tryParseQuarantine.
      this.scheduleReconnect(clampTimerMs(quarantine.expiresAt.getTime() - Date.now()));
      return;
    }

    const retryAfterMs = parseRetryAfterMs(response.headers.get(HEADER_RETRY_AFTER));
    this.resolved.logger.warn('nexus: stream refused - rate limited', {
      status: 429,
      retry_in_ms: retryAfterMs,
      honoured_retry_after: retryAfterMs !== null,
    });
    this.dispatchObserver((o) => o.onFallback?.(FALLBACK_REASON_RATE_LIMITED));
    if (retryAfterMs !== null) {
      this.scheduleReconnect(retryAfterMs);
    } else {
      this.fallBackToPolling();
    }
  }

  private async handleStreamRefusal(controller: AbortController, response: Response): Promise<void> {
    const snippet = await this.readStreamError(response, controller.signal);
    if (controller.signal.aborted || this.closed) return;
    this.streamController = null;
    this.setStreamState('idle');
    const failure = apiErrorFor(
      response.status,
      snippet,
      `nexus: stream returned HTTP ${response.status}`,
    );
    if (response.status === 402) {
      this.billingOverdueFlag = true;
      this.billingRetryAfter = Date.now() + BILLING_RETRY_INTERVAL_MS;
      this.resolved.logger.warn('nexus: stream refused - payment required', { status: 402 });
      this.notifyListeners();
      this.holdStream();
      return;
    }
    if (failure instanceof NexusEnvironmentDisabledError) {
      // Not a transport failure: no strike, straight to the cooldown schedule.
      this.environmentDisabledUntil = Date.now() + BILLING_RETRY_INTERVAL_MS;
      this.resolved.logger.warn('nexus: stream refused - environment switched off', {
        status: 403,
        code: failure.code,
      });
      this.dispatchObserver((o) => o.onFallback?.(FALLBACK_REASON_ENVIRONMENT_DISABLED));
      this.fallBackToPolling();
      return;
    }
    const halt = haltReasonFor(failure);
    if (halt !== null) {
      // Not a transport failure: retrying cannot help until someone acts, so one attempt per window.
      this.recordHalt(halt, failure);
      this.holdStream();
      return;
    }
    this.dispatchObserver((o) => o.onFallback?.(FALLBACK_REASON_TRANSPORT));
    this.afterStreamEnded(failure);
  }

  /**
   * Reads the event stream, applying the liveness deadline.
   *
   * The deadline is reset by every byte, keepalive comments included, so a
   * healthy but quiet stream stays open indefinitely while a connection dropped
   * silently by a proxy is detected rather than read as healthy forever.
   */
  private async readStreamBody(
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    attempt: AbortController,
  ): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseLineParser((name) => {
      if (name === SSE_AUTH_EXPIRING) {
        void this.renewAndReconnect();
        return;
      }
      if (!SSE_EVENT_TYPES.has(name)) return;
      this.resolved.logger.debug('nexus: stream event received', { event: name });
      this.dispatchObserver((o) => o.onEvent?.(name));
      void this.refresh(false);
    });

    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let idleExpired = false;
    const armIdleTimer = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleExpired = true;
        attempt.abort();
        reader.cancel().catch(() => undefined);
      }, clampTimerMs(this.resolved.streamIdleTimeoutMs));
    };

    const onAbort = (): void => {
      reader.cancel().catch(() => undefined);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    armIdleTimer();

    // A read that fails mid-stream carries the only description of what went
    // wrong. Discarding it reports every transport failure as a clean close.
    let readError: unknown;

    try {
      for (;;) {
        let done: boolean;
        let value: Uint8Array | undefined;
        try {
          ({ done, value } = await reader.read());
        } catch (err) {
          readError = err;
          break;
        }
        if (done || signal.aborted || value === undefined) break;

        armIdleTimer();
        if (value.byteLength > STREAM_CHUNK_LIMIT_BYTES) {
          throw new NexusError(
            `nexus: stream sent a ${value.byteLength}-byte chunk, over the ${STREAM_CHUNK_LIMIT_BYTES}-byte limit - reconnecting`,
          );
        }
        parser.push(decoder.decode(value, { stream: true }));
        if (parser.bufferedChars > STREAM_BUFFER_LIMIT_CHARS) {
          throw new NexusError(
            `nexus: stream sent ${STREAM_BUFFER_LIMIT_CHARS} characters with no newline - reconnecting`,
          );
        }
      }

      // The deadline is checked first: an expired timer cancels the reader, so
      // the cancellation is a consequence of the timeout rather than a cause.
      if (idleExpired) {
        throw new NexusTimeoutError('stream', this.resolved.streamIdleTimeoutMs);
      }
      if (readError !== undefined && !signal.aborted) {
        throw new NexusError('nexus: stream read failed', readError);
      }
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      signal.removeEventListener('abort', onAbort);
      reader.cancel().catch(() => undefined);
    }
  }

  /**
   * Accounts for a stream that has ended and decides what happens next.
   *
   * The failure counter is owned here and nowhere else. Resetting it on the way
   * *into* a connection attempt makes the strike limit unreachable and pins the
   * backoff at its first step, turning a failing server into a once-a-second
   * reconnect loop from every open tab.
   */
  private afterStreamEnded(cause: unknown): void {
    if (this.closed) return;

    this.streamFailedAttempts += 1;
    const attempt = this.streamFailedAttempts;

    if (attempt >= MAX_STREAM_ERRORS) {
      this.resolved.logger.warn('nexus: stream failing - falling back to polling', {
        consecutive_failures: attempt,
        cause,
      });
      this.dispatchObserver((o) => o.onFallback?.(FALLBACK_REASON_MAX_ERRORS));
      this.fallBackToPolling();
      return;
    }

    const delay = jitter(exponentialBackoffMs(attempt));
    this.resolved.logger.warn('nexus: stream ended - reconnecting', {
      attempt,
      retry_in_ms: delay,
      cause,
    });
    this.dispatchObserver((o) => o.onReconnectAttempt?.(attempt));
    this.scheduleReconnect(delay);
  }

  private scheduleReconnect(delayMs: number): void {
    if (this.closed) return;
    this.clearTimer('streamReconnectTimer');
    this.setStreamState('reconnecting');
    this.notifyListeners();
    this.streamReconnectTimer = setTimeout(() => {
      this.streamReconnectTimer = undefined;
      if (this.closed || this.streamController) return;
      this.openStream();
    }, clampTimerMs(delayMs));
  }

  /**
   * Stops attempting the live stream for a while and relies on the TTL refresh,
   * which reads drive - no timer starts one. The stream is retried on the
   * cooldown schedule; the failure counter is cleared only there, when a fresh
   * session genuinely begins.
   */
  private fallBackToPolling(): void {
    if (this.closed) return;
    this.clearTimer('cooldownTimer');
    this.setStreamState('polling');
    this.notifyListeners();
    this.announceStreamNeverConnected();

    const schedule = this.resolved.reconnectCooldownMs;
    const index = Math.min(this.cooldownAttempts, schedule.length - 1);
    const delay = schedule[index]!;
    this.cooldownAttempts += 1;

    this.resolved.logger.info('nexus: polling for updates', { retry_stream_in_ms: delay });

    this.cooldownTimer = setTimeout(() => {
      this.cooldownTimer = undefined;
      if (this.closed || this.streamController) return;
      this.streamFailedAttempts = 0;
      this.openStream();
    }, clampTimerMs(delay));
  }

  /**
   * Announces, once, that the stream has never connected.
   *
   * A client that gives up before ever connecting is otherwise invisible: reads
   * keep succeeding on the TTL, and the default logger discards every level, so
   * a consumer who configured no logger - the documented default - sees a
   * working integration whose values never change. The console is used only when
   * no logger was supplied; a consumer who wired one up chose their channel. A
   * later outage is deliberately not announced here: by then the observer
   * callbacks and the stream-state signal have a connection to report the loss
   * of.
   */
  private announceStreamNeverConnected(): void {
    if (this.streamEverConnected || this.streamUnavailableAnnounced) return;
    this.streamUnavailableAnnounced = true;

    const fields = { ttl_ms: this.resolved.ttlMs };
    this.resolved.logger.warn(MSG_STREAM_NEVER_CONNECTED, fields);
    if (this.resolved.loggerConfigured) return;
    if (typeof console === 'undefined') return;
    // The one report the SDK may not swallow - see the doc comment above.
    // eslint-disable-next-line no-console
    console.warn(MSG_STREAM_NEVER_CONNECTED, fields);
  }

  // ── AB testing ────────────────────────────────────────────────────────────

  /**
   * Evaluates flags through the AB Testing endpoint.
   *
   * Always a live call: targeting rules and rollout buckets depend on the
   * supplied identity, so a cached answer would be the wrong answer.
   *
   * Attribute values are strings. The service's cohort matcher compares strings
   * with `eq` / `neq` / `in`, and the endpoint's own request type is
   * string-to-string - a number or a boolean is answered with a 400. The
   * signature says so rather than accepting the value and letting the request
   * fail, and nothing here stringifies: a coerced attribute that then matches
   * no rule is harder to diagnose than a compile error.
   */
  async evaluateAB(
    keys: string[],
    userId: string,
    attributes: Record<string, string> = {},
    signal?: AbortSignal,
  ): Promise<Record<string, boolean>> {
    if (this.closed) throw new NexusClosedError();

    const combined = combineSignals(this.lifetime.signal, signal);
    let text: string;
    try {
      text = await withRenewal(this.resolved.auth, async () =>
        fetchAndRead(
          this.resolved.evaluateAbUrl,
          {
            method: 'POST',
            headers: {
              ...(await this.resolved.auth.headers()),
              ...(this.resolved.sdkHeader !== undefined
                ? { [HEADER_SDK]: this.resolved.sdkHeader }
                : {}),
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ keys, user_id: userId, attributes }),
            redirect: 'error',
          },
          this.resolved.requestTimeoutMs,
          'evaluate-ab',
          async (answer, readSignal) => {
            await throwForStatus(answer, 'evaluate-ab', readSignal);
            return readBodyText(answer, 'evaluate-ab', undefined, readSignal);
          },
          combined.signal,
          this.resolved.fetch,
        ),
      );
    } catch (err) {
      // The same states a sync would record: a 402 or a quarantine applies to
      // the whole client, whichever endpoint surfaced it.
      if (err instanceof NexusBillingError) {
        this.billingOverdueFlag = true;
        this.billingRetryAfter = Date.now() + BILLING_RETRY_INTERVAL_MS;
        this.notifyListeners();
      } else if (err instanceof NexusEnvironmentDisabledError) {
        this.environmentDisabledUntil = Date.now() + BILLING_RETRY_INTERVAL_MS;
        this.notifyListeners();
      } else if (err instanceof NexusQuarantinedError) {
        this.quarantineUntil = err.expiresAt;
        this.dispatchObserver((o) => o.onQuarantined?.(err.reason, err.expiresAt));
        this.notifyListeners();
      } else {
        // Only what describes the client, not this request: a bad key list must not stop every sync.
        const halt = haltReasonFor(err);
        if (halt !== null && EVALUATE_AB_HALTS.has(halt)) this.recordHalt(halt, err);
      }
      throw err;
    } finally {
      combined.dispose();
    }

    let payload: unknown;
    try {
      payload = parseJsonLossless(text);
    } catch (err) {
      throw new NexusError('nexus: evaluate-ab response is not valid JSON', err);
    }
    return decodeEvaluateResults(payload);
  }

  // ── Extension points ──────────────────────────────────────────────────────

  /**
   * Runs a callback in whatever context the host framework needs. Angular
   * overrides it to re-enter the zone so change detection sees the update.
   */
  protected runInHostContext(fn: () => void): void {
    fn();
  }

  /** Called after the snapshot is replaced. Angular bumps its signal here. */
  protected onSnapshotReplaced(): void {
    // Nothing by default.
  }

  /**
   * Whether this environment can hold a stream open.
   *
   * The core checks only for the platform primitives it needs. Whether the
   * process *should* hold a long-lived connection is a different question -
   * during server-side rendering it should not - and that answer belongs to the
   * framework layer, which knows: Angular reads `PLATFORM_ID`, React and Vue
   * add `hasBrowserGlobals()`.
   */
  protected isStreamingSupported(): boolean {
    return hasStreamingPrimitives();
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  private setStreamState(state: NexusStreamState): void {
    this.streamStateValue = state;
  }

  /** Renews the credential ahead of expiry and reopens the stream with it; a key source declines. */
  private async renewAndReconnect(): Promise<void> {
    const now = Date.now();
    if (now - this.lastAuthExpiringAt < AUTH_EXPIRING_COOLDOWN_MS) return;
    this.lastAuthExpiringAt = now;
    // The stream this warning arrived on; a disconnect or a newer stream meanwhile cancels the reconnect.
    const stream = this.streamController;
    let renewed = false;
    try {
      renewed = await this.resolved.auth.renew();
    } catch (err) {
      this.resolved.logger.warn('nexus: credential renewal ahead of expiry failed', { cause: err });
    }
    if (!renewed || this.closed || stream === null || stream.signal.aborted) return;
    if (this.streamController !== stream) return;
    this.disconnectStream();
    this.connectStream();
  }

  /** Records a refusal retrying cannot fix by itself; warns once per new reason. */
  private recordHalt(reason: NexusHaltReason, cause: unknown): void {
    if (this.closed) return;
    const changed = this.haltReasonValue !== reason;
    this.haltReasonValue = reason;
    this.haltRetryAfter = Date.now() + HALT_RETRY_INTERVAL_MS;
    this.lastSyncErrorValue = null;
    this.lastSyncRefused = true;
    if (changed) {
      this.resolved.logger.warn('nexus: refused by the server - pausing background refresh', {
        reason,
        retry_in_ms: HALT_RETRY_INTERVAL_MS,
        cause,
      });
    }
    const fallback = reason === 'service_locked' ? FALLBACK_REASON_SERVICE_LOCKED : FALLBACK_REASON_TRANSPORT;
    this.dispatchObserver((o) => o.onFallback?.(fallback));
    this.notifyListeners();
  }

  /** The latest moment until which the server has told this client to stay away. */
  private streamHoldUntil(): number {
    return Math.max(
      this.quarantineUntil?.getTime() ?? 0,
      this.environmentDisabledUntil,
      this.billingOverdueFlag ? this.billingRetryAfter : 0,
      this.haltRetryAfter,
    );
  }

  /** Waits out the current hold before the next stream attempt, without counting a strike. */
  private holdStream(): void {
    const hold = this.streamHoldUntil() - Date.now();
    if (hold > 0) this.scheduleReconnect(hold);
    else this.afterStreamEnded(new NexusError('nexus: stream refused'));
  }

  private clearTimer(
    field: 'syncRetryTimer' | 'streamReconnectTimer' | 'cooldownTimer' | 'streamHealthyTimer',
  ): void {
    const timer = this[field];
    if (timer !== undefined) {
      clearTimeout(timer);
      this[field] = undefined;
    }
  }

  /**
   * The single dispatcher for consumer change listeners. Every listener is
   * called; one that raises is reported and does not stop the others.
   */
  protected notifyListeners(): void {
    if (this.listeners.size === 0) return;
    this.runInHostContext(() => {
      // A snapshot, so a listener that unsubscribes another mid-dispatch cannot skip it.
      const snapshot = Array.from(this.listeners);
      for (const listener of snapshot) {
        try {
          listener();
        } catch (err) {
          this.resolved.logger.error('nexus: a change listener threw', { cause: err });
        }
      }
    });
  }

  /**
   * The single dispatcher for observer callbacks.
   *
   * An exception raised by a consumer callback is absorbed *and* reported, per
   * the OpenTelemetry error-handling specification; absorbing it silently
   * violates the other half. Every observer call in the SDK goes through here,
   * and a test walks the source to keep it that way.
   */
  protected dispatchObserver(fn: (observer: NexusStreamObserver) => void): void {
    this.runInHostContext(() => {
      try {
        fn(this.resolved.observer);
      } catch (err) {
        this.resolved.logger.error('nexus: a stream observer callback threw', { cause: err });
      }
    });
  }
}

// ── Module-level helpers ─────────────────────────────────────────────────────

/** Normalizes non-`Error` sync rejections so `lastSyncError` is always an `Error` instance. */
function normalizeSyncError(err: unknown): Error {
  return err instanceof Error ? err : new NexusError('nexus: sync failed', err);
}

/** Whether the primitives a fetch-based event stream needs are present. */
export function hasStreamingPrimitives(): boolean {
  return (
    typeof fetch === 'function' &&
    typeof AbortController === 'function' &&
    typeof ReadableStream === 'function' &&
    typeof TextDecoder === 'function'
  );
}

/** A function, not an inline check: TypeScript would otherwise keep a narrowing across an await. */
function hostAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Whether this is a browser rather than a server-side rendering pass.
 *
 * React and Vue use it to keep the stream closed while the component tree is
 * being rendered on a server: a long-lived connection opened during SSR is
 * never torn down by anything the framework calls, and it holds the request
 * open.
 */
export function hasBrowserGlobals(): boolean {
  // A real DOM, not an SSR shim that sets `window: undefined` or `document: null`.
  const g = globalThis as { window?: unknown; document?: { createElement?: unknown } | null };
  return (
    typeof g.window === 'object' &&
    g.window !== null &&
    typeof g.document === 'object' &&
    g.document !== null &&
    typeof g.document.createElement === 'function'
  );
}

/** Whether this is a Web Worker or Service Worker global scope, which has fetch but no DOM. */
export function isWorkerGlobal(): boolean {
  const scope = (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope;
  return typeof scope === 'function' && globalThis instanceof (scope as abstract new () => object);
}

/**
 * Whether retrying this failure could ever produce a different answer.
 *
 * The list is the exhaustive set of failures that are not transport: a
 * credential the server rejects, an endpoint that does not exist, and a body too
 * large to read. Anything else - including a bare `TypeError` from `fetch` -
 * gets the backoff schedule.
 */
/** Sorted key names for the startup record, capped so a large service stays one readable line. */
export const STARTUP_NAMES_LIMIT = 50;

export function startupNames(keys: Iterable<string>): string[] {
  const sorted = [...keys].sort((a, b) => (a < b ? -1 : Number(a > b)));
  if (sorted.length <= STARTUP_NAMES_LIMIT) return sorted;
  return [...sorted.slice(0, STARTUP_NAMES_LIMIT), `+${sorted.length - STARTUP_NAMES_LIMIT} more`];
}

/** The refusals of `evaluate-ab` that describe the client rather than the one request. */
const EVALUATE_AB_HALTS: ReadonlySet<NexusHaltReason> = new Set([
  'service_locked',
  'unauthorized',
  'not_found',
  'tenant_deleted',
]);

/** Which permanent refusal an error is, or `null` for a failure the backoff schedule may retry. */
function haltReasonFor(err: unknown): NexusHaltReason | null {
  if (err instanceof NexusServiceLockedError) return 'service_locked';
  if (err instanceof NexusUnauthorizedError) return 'unauthorized';
  if (err instanceof NexusNotFoundError) return 'not_found';
  if (err instanceof NexusDevSessionError) return 'dev_session';
  if (err instanceof NexusEnvironmentDisabledError) return null;
  // The stream maps statuses through apiErrorFor, so its 401 and 404 arrive as plain API errors.
  if (err instanceof NexusApiError) return API_STATUS_HALTS.get(err.status) ?? null;
  return null;
}

const API_STATUS_HALTS: ReadonlyMap<number, NexusHaltReason> = new Map([
  [400, 'bad_request'],
  [401, 'unauthorized'],
  [403, 'forbidden'],
  [404, 'not_found'],
  [410, 'tenant_deleted'],
]);

/**
 * Performs `GET /v1/sync`. Returns `null` on 304 Not Modified.
 *
 * The `Host` header is not set: browsers forbid it and strip it silently. The
 * browser derives it from the request URL, which is what the backend validates.
 */
function fetchSnapshot(
  resolved: ResolvedConfig,
  etag: string | null,
  signal: AbortSignal,
  previousKind: string,
): Promise<SyncSnapshot | null> {
  return withRenewal(
    resolved.auth,
    () => fetchSnapshotOnce(resolved, etag, signal, previousKind),
    signal,
  );
}

async function fetchSnapshotOnce(
  resolved: ResolvedConfig,
  etag: string | null,
  signal: AbortSignal,
  previousKind: string,
): Promise<SyncSnapshot | null> {
  const headers: Record<string, string> = {
    ...(await untilAborted(() => resolved.auth.headers(), signal)),
  };
  if (resolved.sdkHeader !== undefined) headers[HEADER_SDK] = resolved.sdkHeader;
  if (etag) headers[HEADER_IF_NONE_MATCH] = etag;

  const read = await fetchAndRead(
    resolved.syncUrl,
    { method: 'GET', headers, redirect: 'error' },
    resolved.requestTimeoutMs,
    'sync',
    async (response, readSignal) => {
      await throwForStatus(response, 'sync', readSignal);
      if (response.status === 304) return null;
      return {
        text: await readBodyText(response, 'sync', undefined, readSignal),
        etag: response.headers.get(HEADER_ETAG) ?? '',
      };
    },
    signal,
    resolved.fetch,
  );
  if (read === null) return null;

  let raw: unknown;
  try {
    raw = parseJsonLossless(read.text);
  } catch (err) {
    throw new NexusError('nexus: sync response is not valid JSON', err);
  }
  const decoded = decodeSyncPayload(raw, previousKind);
  if (decoded.dropped.length > 0) {
    resolved.logger.warn('nexus: dropped malformed entries from the sync', {
      keys: startupNames(decoded.dropped),
    });
  }
  if (decoded.secretsDiscarded && !secretsWarned.has(resolved)) {
    secretsWarned.add(resolved);
    resolved.logger.warn('nexus: the server sent secrets to a browser client - discarded');
  }
  return {
    keyType: decoded.keyType,
    kind: decoded.kind,
    configs: decoded.configs,
    flags: decoded.flags,
    errors: decoded.errors,
    syncedAt: Date.now(),
    etag: read.etag,
  };
}

/** Clients already told that a payload carried secrets, so the warning appears once per client. */
const secretsWarned = new WeakSet<ResolvedConfig>();

/** Warns when the set of omitted resources changes, so a steady omission is reported once. */
function reportOmissions(
  resolved: ResolvedConfig,
  previous: readonly NexusSyncError[],
  next: readonly NexusSyncError[],
): void {
  const id = (e: NexusSyncError): string => `${e.code}:${e.resourceType}:${e.key}`;
  const before = new Set(previous.map(id));
  const after = next.map(id);
  if (after.length === before.size && after.every((k) => before.has(k))) return;
  if (after.length === 0) return;
  resolved.logger.warn('nexus: the server left resources out of the sync', { omitted: after });
}

/**
 * One signal that aborts when either does; `AbortSignal.any` where the engine has it. `dispose`
 * detaches the fallback's listeners, which would otherwise pile up on the client's lifetime signal.
 */
function combineSignals(
  a: AbortSignal,
  b: AbortSignal | undefined,
): { signal: AbortSignal; dispose: () => void } {
  if (!b) return { signal: a, dispose: () => undefined };
  if (typeof AbortSignal.any === 'function') return { signal: AbortSignal.any([a, b]), dispose: () => undefined };
  const controller = new AbortController();
  if (a.aborted || b.aborted) {
    controller.abort();
    return { signal: controller.signal, dispose: () => undefined };
  }
  const relay = (): void => {
    controller.abort();
  };
  a.addEventListener('abort', relay, { once: true });
  b.addEventListener('abort', relay, { once: true });
  return {
    signal: controller.signal,
    dispose: () => {
      a.removeEventListener('abort', relay);
      b.removeEventListener('abort', relay);
    },
  };
}

