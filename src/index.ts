// ── Client & storage ──────────────────────────────────────────────────────────
export {
  DEFAULT_BACKGROUND_TTL_MS,
  DEFAULT_FOREGROUND_REFRESH_MIN_INTERVAL_MS,
  DEFAULT_MOBILE_TTL_MS,
  NexusClient,
} from './nexus-client';
export type {
  AppStateLike,
  AppStateStatusLike,
  BackgroundPollingMode,
  NexusConfig,
} from './nexus-client';
export { deriveStorageKey } from './storage';
export type { NexusStorage } from './storage';

// ── React integration ─────────────────────────────────────────────────────────
export { NexusNotInitializedError } from './nexus-errors';
export {
  NexusProvider,
  useConfig,
  useEvaluateAB,
  useFlag,
  useNexus,
  useNexusBillingOverdue,
  useNexusDegraded,
  useNexusHaltReason,
  useNexusHydratedFromCache,
  useNexusKind,
  useNexusQuarantinedUntil,
  useNexusSync,
  useNexusSyncErrors,
  useNexusSyncedAt,
} from './nexus-react';
export type { NexusProviderProps, NexusProviderStatus } from './nexus-react';

// ── Shared core ───────────────────────────────────────────────────────────────
export { NOOP_LOGGER, assertPublicKey } from './core';
export type {
  NexusChangeListener,
  NexusHaltReason,
  NexusLogFields,
  NexusLogger,
  NexusSyncError,
  PublicApiKey,
} from './core';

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
} from './core';
