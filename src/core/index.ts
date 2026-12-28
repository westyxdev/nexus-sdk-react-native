// GENERATED FILE - DO NOT EDIT.
//
// Copied from the shared sources (@westyx-nexus/sdk-internal v0.25.0), which
// are where this file is written and tested. Editing it here would create a
// second version of the client - the exact problem the shared sources
// exist to prevent - and the integrity job in this repository's pipeline would
// fail.
//
// To change it: edit src/index.ts in the sdk/internal repository, run
// `node scripts/sync-to-sdks.mjs`, and commit the result in every target.

// Core client
export {
  HALT_RETRY_INTERVAL_MS,
  NexusCoreClient,
  STREAM_HEALTHY_MS,
  deserializeSnapshot,
  hasBrowserGlobals,
  hasStreamingPrimitives,
  isWorkerGlobal,
  serializeSnapshot,
} from './client';
export type {
  ConfigEntry,
  FlagEntry,
  NexusChangeListener,
  NexusConnectionState,
  NexusHaltReason,
  NexusStreamState,
  NexusSyncError,
  SerializedSnapshot,
  SyncSnapshot,
} from './client';

// Credentials
export { KeyAuth } from './auth';
export type { AuthSource } from './auth';
export { DEV_SESSION_PATH, DevSessionAuth, fetchDevSession } from './dev-session';
export type { DevSession, DevSessionOptions } from './dev-session';

// Configuration
export {
  DEFAULT_RECONNECT_COOLDOWN_MINUTES,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_STREAM_CONNECT_TIMEOUT_MS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  DEFAULT_TTL_MS,
  assertPublicKey,
  isDevHost,
  isDevOrigin,
  isDevSessionConfig,
  redactKey,
  resolveConfig,
} from './config';
export type { NexusCoreConfig, PublicApiKey, ResolvedConfig } from './config';

// Logging
export { NOOP_LOGGER, guardLogger, normaliseLogger } from './logger';
export type { NexusLogFields, NexusLogger } from './logger';

// Stream observer
export {
  FALLBACK_REASON_MAX_ERRORS,
  FALLBACK_REASON_RATE_LIMITED,
  FALLBACK_REASON_TRANSPORT,
  FALLBACK_REASON_ENVIRONMENT_DISABLED,
  FALLBACK_REASON_SERVICE_LOCKED,
  NOOP_STREAM_OBSERVER,
  OBSERVER_HOOK_NAMES,
} from './observer';
export type { NexusStreamObserver } from './observer';

// Errors
export {
  NexusAbAddonNotAvailableError,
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

// Backoff
export { exponentialBackoffMs, jitter } from './backoff';

// Lossless JSON
export { HAS_JSON_SOURCE_ACCESS, parseJsonLossless, stringifyJsonLossless } from './json';

// HTTP helpers - exported for the SDKs' own tests, not part of their public API
export {
  ERROR_BODY_SNIPPET_BYTES,
  HEADER_API_KEY,
  HEADER_SDK,
  RESPONSE_BODY_LIMIT_BYTES,
  parseRetryAfterMs,
  tryParseQuarantine,
  utf8ByteLength,
} from './http';
