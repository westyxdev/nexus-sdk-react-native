// GENERATED FILE - DO NOT EDIT.
//
// Copied from the shared sources (@westyx-nexus/sdk-internal v0.23.1), which
// are where this file is written and tested. Editing it here would create a
// second version of the client - the exact problem the shared sources
// exist to prevent - and the integrity job in this repository's pipeline would
// fail.
//
// To change it: edit src/observer.ts in the sdk/internal repository, run
// `node scripts/sync-to-sdks.mjs`, and commit the result in every target.

/**
 * Structured callbacks fired at well-defined moments of the stream lifecycle.
 *
 * The observer is the canonical source of stream state for dashboards and
 * telemetry; the logger carries human-readable text. A consumer can set both,
 * neither, or one.
 *
 * # Contract
 *
 * Every method is optional. Calls are synchronous and must return promptly -
 * the SDK does not defer them. An exception raised by an observer method is
 * absorbed and reported through the logger, so a faulty observer cannot break
 * the stream lifecycle; it is never silently swallowed.
 */
export interface NexusStreamObserver {
  /** Fires when the stream connects and the server's response is readable. */
  readonly onConnected?: () => void;

  /**
   * Fires when the connection ends - an explicit disconnect, a server close, or
   * a transport error. The argument is the causing error, or `null` for a clean
   * disconnect.
   */
  readonly onDisconnected?: (cause: unknown) => void;

  /**
   * Fires for every recognised event, before the SDK runs the event-triggered
   * refresh. Unrecognised event names are not surfaced.
   */
  readonly onEvent?: (name: string) => void;

  /**
   * Fires before a reconnect attempt is scheduled. `attempt` is the consecutive
   * failure count since the last successful connection, 1-based.
   */
  readonly onReconnectAttempt?: (attempt: number) => void;

  /**
   * Fires when the SDK stops relying on the live stream and leans on TTL
   * polling, or when the sync path degrades. Treat `reason` as open-ended.
   */
  readonly onFallback?: (reason: string) => void;

  /** Fires when the server returns 429 with a quarantine body. */
  readonly onQuarantined?: (reason: string, expiresAt: Date) => void;
}

/** Used when no observer is configured. */
export const NOOP_STREAM_OBSERVER: NexusStreamObserver = {};

/** Reason values passed to `onFallback`. */
export const FALLBACK_REASON_MAX_ERRORS = 'max-errors';
export const FALLBACK_REASON_RATE_LIMITED = 'rate-limited';
export const FALLBACK_REASON_TRANSPORT = 'transport';
export const FALLBACK_REASON_ENVIRONMENT_DISABLED = 'environment-disabled';
export const FALLBACK_REASON_SERVICE_LOCKED = 'service-locked';

/**
 * The complete set of observer hook names.
 *
 * A build-time test in each SDK walks the source and fails if any file outside
 * the guarded dispatcher's own touches one of these names: a guard nothing
 * prevents you from bypassing is a convention, not a guarantee.
 */
export const OBSERVER_HOOK_NAMES = [
  'onConnected',
  'onDisconnected',
  'onEvent',
  'onReconnectAttempt',
  'onFallback',
  'onQuarantined',
] as const;
