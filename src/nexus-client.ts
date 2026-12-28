import {
  NexusClosedError,
  NexusConfigError,
  NexusCoreClient,
  type NexusCoreConfig,
  type ResolvedConfig,
  type SyncSnapshot,
  isDevOrigin,
  isDevSessionConfig,
  resolveConfig,
} from './core';
import { MAX_TIMER_MS, clampTimerMs } from './core/backoff';
import {
  type AppStateLike,
  type AppStateStatusLike,
  resolveDefaultAppState,
  resolveDefaultDevServerOrigin,
} from './rn-app-state';
import {
  type NexusStorage,
  deriveStorageKey,
  loadCachedSnapshot,
  removeCachedSnapshot,
  saveCachedSnapshot,
} from './storage';

export type { AppStateLike, AppStateStatusLike } from './rn-app-state';

declare const __NEXUS_SDK_VERSION__: string;
const SDK_HEADER = `react-native/${__NEXUS_SDK_VERSION__}`;

/** Default foreground cache lifetime in milliseconds (5 minutes). */
export const DEFAULT_MOBILE_TTL_MS = 300_000;
/** Default background polling interval when `backgroundPolling` is `'minimal'` (30 minutes). */
export const DEFAULT_BACKGROUND_TTL_MS = 1_800_000;
/** Default minimum interval between foreground-resume refreshes (60 seconds). */
export const DEFAULT_FOREGROUND_REFRESH_MIN_INTERVAL_MS = 60_000;

/** Polling behaviour while the app is backgrounded or inactive. */
export type BackgroundPollingMode = 'minimal' | 'off';

/** Origin of the snapshot currently held by the client. */
export type NexusSnapshotSource = 'cache' | 'network';

/** Configuration for the Westyx Nexus React Native SDK. */
export interface NexusConfig
  extends Omit<
    NexusCoreConfig,
    'streamConnectTimeoutMs' | 'streamIdleTimeoutMs' | 'sseReconnectCooldown' | 'streamObserver'
  > {
  /** Optional offline snapshot storage adapter (AsyncStorage, MMKV, or custom). */
  storage?: NexusStorage;
  /** Optional Metro dev-server origin override for keyless `__DEV__` sessions (e.g. `` `http://${Constants.expoConfig?.hostUri}` ``; scheme required, no path). */
  devServerUrl?: string;
  /** Polling mode while app is not active. Defaults to `'minimal'`. */
  backgroundPolling?: BackgroundPollingMode;
  /** Polling interval in milliseconds when `backgroundPolling` is `'minimal'`. Defaults to 1 800 000. */
  backgroundTtlMs?: number;
  /** Minimum milliseconds between foreground-resume refreshes. Defaults to 60 000. */
  foregroundRefreshMinIntervalMs?: number;
  /** Optional `AppState` implementation (primarily for tests). Defaults to `react-native`'s `AppState`. */
  appState?: AppStateLike;
}

interface ResolvedMobileOptions {
  readonly storage: NexusStorage | undefined;
  readonly backgroundPolling: BackgroundPollingMode;
  readonly backgroundTtlMs: number;
  readonly foregroundRefreshMinIntervalMs: number;
  readonly appState: AppStateLike | null;
}

/**
 * The Westyx Nexus React Native SDK client.
 *
 * Polling-only mobile client with `AppState`-aware cadence and optional offline
 * snapshot caching (`NexusStorage`) supporting stale-while-revalidate startup.
 */
export class NexusClient extends NexusCoreClient {
  /**
   * Validates configuration, hydrates from `storage` when available (stale-while-revalidate),
   * or performs a blocking initial sync on cold boot.
   *
   * @throws {NexusConfigError} On any invalid configuration option.
   * @throws {NexusClosedError} When `signal` aborted before startup completed.
   * @throws {NexusInitError} When cold-boot initial sync fails.
   */
  static async create(config: NexusConfig, signal?: AbortSignal): Promise<NexusClient> {
    if (config === null || typeof config !== 'object' || Array.isArray(config)) {
      throw new NexusConfigError('config', `must be an object, got ${describeKind(config)}`);
    }

    const mobile = validateMobileOptions(config);
    const coreConfig: NexusCoreConfig = {
      ...config,
      ttlMs: config.ttlMs ?? DEFAULT_MOBILE_TTL_MS,
      sdkHeader: SDK_HEADER,
    };

    if (isDevSessionConfig(coreConfig)) {
      return NexusClient.createDevSession(config.devServerUrl, coreConfig, mobile, signal);
    }

    // Validate baseUrl / apiKey / ttlMs / requestTimeoutMs / fetch / logger up front
    // before touching storage or resolving AppState.
    const validated = resolveConfig(coreConfig);
    if (signal?.aborted) throw new NexusClosedError();

    const appState = mobile.appState ?? (await resolveDefaultAppState());
    if (signal?.aborted) throw new NexusClosedError();

    const resolvedMobile: ResolvedMobileOptions = { ...mobile, appState };

    if (mobile.storage !== undefined) {
      const storageKey = deriveStorageKey(config.baseUrl!, config.apiKey!);
      const cached = await loadCachedSnapshot(mobile.storage, storageKey, validated.logger);
      if (signal?.aborted) throw new NexusClosedError();

      if (cached !== null) {
        const { resolved, snapshot } = NexusCoreClient.hydrate(coreConfig, cached);
        const client = new NexusClient(resolved, snapshot, resolvedMobile, storageKey, true);
        const age = Math.max(0, Date.now() - snapshot.syncedAt);
        if (age >= client.ttlMs) {
          client.triggerBackgroundRefresh();
        }
        return client;
      }

      const { resolved, snapshot } = await NexusCoreClient.bootstrap(coreConfig, undefined, signal);
      const client = new NexusClient(resolved, snapshot, resolvedMobile, storageKey, false);
      client.enqueuePersist();
      return client;
    }

    const { resolved, snapshot } = await NexusCoreClient.bootstrap(coreConfig, undefined, signal);
    return new NexusClient(resolved, snapshot, resolvedMobile, undefined, false);
  }

  private static async createDevSession(
    devServerUrl: string | undefined,
    coreConfig: NexusCoreConfig,
    mobile: ResolvedMobileOptions,
    signal: AbortSignal | undefined,
  ): Promise<NexusClient> {
    if ((globalThis as { __DEV__?: unknown }).__DEV__ !== true) {
      throw new NexusConfigError(
        'baseUrl',
        'keyless developer sessions are allowed only in __DEV__ builds - set baseUrl and apiKey',
      );
    }
    const origin = await resolveDevOrigin(devServerUrl);
    if (signal?.aborted) throw new NexusClosedError();

    const appState = mobile.appState ?? (await resolveDefaultAppState());
    if (signal?.aborted) throw new NexusClosedError();

    // Dev sessions are ephemeral: skip offline storage hydration and persistence.
    const resolvedMobile: ResolvedMobileOptions = { ...mobile, storage: undefined, appState };
    const { resolved, snapshot } = await NexusCoreClient.bootstrap(
      coreConfig,
      undefined,
      signal,
      { origin, allowNonBrowser: true },
    );
    return new NexusClient(resolved, snapshot, resolvedMobile, undefined, false);
  }

  private readonly storage: NexusStorage | undefined;
  private readonly storageKey: string | undefined;
  private readonly backgroundPolling: BackgroundPollingMode;
  private readonly backgroundTtlMs: number;
  private readonly foregroundRefreshMinIntervalMs: number;
  private readonly appState: AppStateLike | null;
  private readonly hydratedFromCacheValue: boolean;
  private hasLiveSyncValue: boolean;

  private pollingActive = false;
  private pollTimer: ReturnType<typeof setTimeout> | undefined;
  private appStateSubscription: { remove(): void } | null = null;
  private currentAppState: AppStateStatusLike = 'active';
  private lastForegroundRefreshAt = Number.NEGATIVE_INFINITY;
  private lastPersistedRevision: number;
  private persistChain: Promise<void> = Promise.resolve();
  private cacheEvictedForHalt = false;

  private constructor(
    resolved: ResolvedConfig,
    snapshot: SyncSnapshot,
    mobile: ResolvedMobileOptions,
    storageKey: string | undefined,
    hydratedFromCache: boolean,
  ) {
    super(resolved, snapshot);
    this.storage = mobile.storage;
    this.storageKey = storageKey;
    this.backgroundPolling = mobile.backgroundPolling;
    this.backgroundTtlMs = mobile.backgroundTtlMs;
    this.foregroundRefreshMinIntervalMs = mobile.foregroundRefreshMinIntervalMs;
    this.appState = mobile.appState;
    this.hydratedFromCacheValue = hydratedFromCache;
    this.hasLiveSyncValue = !hydratedFromCache;
    this.lastPersistedRevision = this.snapshotRevision;

    if (this.storage !== undefined && this.storageKey !== undefined) {
      this.subscribe(() => {
        this.persistIfChanged();
      });
    }
  }

  /** The resolved foreground cache lifetime in milliseconds. */
  get ttlMs(): number {
    return this.resolved.ttlMs;
  }

  /** `true` when this client booted from `storage` instead of a blocking network sync. */
  get hydratedFromCache(): boolean {
    return this.hydratedFromCacheValue;
  }

  /** Whether the current snapshot originates from offline `'cache'` or a live `'network'` sync (200 or 304). */
  get snapshotSource(): NexusSnapshotSource {
    return this.hasLiveSyncValue ? 'network' : 'cache';
  }

  /** `true` once a live `GET /v1/sync` (200 or 304) has succeeded in this client's lifetime. */
  get hasLiveSync(): boolean {
    return this.hasLiveSyncValue;
  }

  /**
   * Starts `AppState`-aware TTL polling. Idempotent; no-op once closed.
   */
  startPolling(): void {
    if (this.isClosed || this.pollingActive) return;
    this.pollingActive = true;
    this.currentAppState = this.appState?.currentState ?? 'active';

    if (this.appState !== null) {
      this.appStateSubscription = this.appState.addEventListener('change', (nextState) => {
        this.handleAppStateChange(nextState);
      });
    }
    this.schedulePoll();
  }

  /** Stops polling and detaches the `AppState` listener without closing the client. */
  stopPolling(): void {
    this.pollingActive = false;
    this.clearPollTimer();
    this.appStateSubscription?.remove();
    this.appStateSubscription = null;
  }

  /** Stops polling, removes the `AppState` listener, cancels in-flight work, and closes the client. */
  override close(): void {
    this.stopPolling();
    super.close();
  }

  /** React Native SDK is polling-only; SSE streams are never opened on mobile. */
  protected override isStreamingSupported(): boolean {
    return false;
  }

  /** Marks that a live `GET /v1/sync` (HTTP 200 or 304) has completed. */
  protected override onSnapshotReplaced(): void {
    this.hasLiveSyncValue = true;
  }

  private persistIfChanged(): void {
    if (this.isClosed || this.storage === undefined || this.storageKey === undefined) return;
    if (
      this.haltReason === 'unauthorized' ||
      this.haltReason === 'not_found' ||
      this.haltReason === 'tenant_deleted'
    ) {
      if (!this.cacheEvictedForHalt) {
        this.cacheEvictedForHalt = true;
        this.lastPersistedRevision = -1;
        this.enqueueRemove();
      }
      return;
    }
    this.cacheEvictedForHalt = false;
    if (this.snapshotRevision === this.lastPersistedRevision) return;
    this.lastPersistedRevision = this.snapshotRevision;
    this.enqueuePersist();
  }

  private enqueuePersist(): void {
    const storage = this.storage;
    const key = this.storageKey;
    if (storage === undefined || key === undefined) return;
    const payload = this.exportSnapshotString();
    this.persistChain = this.persistChain.then(() =>
      saveCachedSnapshot(storage, key, payload, this.resolved.logger),
    );
  }

  private enqueueRemove(): void {
    const storage = this.storage;
    const key = this.storageKey;
    if (storage === undefined || key === undefined) return;
    this.persistChain = this.persistChain.then(() =>
      removeCachedSnapshot(storage, key, this.resolved.logger),
    );
  }

  private handleAppStateChange(nextState: AppStateStatusLike): void {
    if (this.isClosed || !this.pollingActive) return;
    const prevState = this.currentAppState;
    this.currentAppState = nextState;

    if (nextState === 'active') {
      if (!isForegroundState(prevState) && !this.degraded) {
        const now = Date.now();
        const sinceSync = Math.max(0, now - this.syncedAt.getTime());
        const sinceResume = now - this.lastForegroundRefreshAt;
        if (
          sinceSync >= this.foregroundRefreshMinIntervalMs &&
          sinceResume >= this.foregroundRefreshMinIntervalMs
        ) {
          this.lastForegroundRefreshAt = now;
          this.triggerBackgroundRefresh();
        }
      }
      this.schedulePoll();
      return;
    }

    if (this.backgroundPolling === 'off') {
      this.clearPollTimer();
      return;
    }
    this.schedulePoll();
  }

  private schedulePoll(): void {
    this.clearPollTimer();
    if (this.isClosed || !this.pollingActive) return;

    const isForeground = isForegroundState(this.currentAppState);
    if (!isForeground && this.backgroundPolling === 'off') return;

    const interval = isForeground ? this.resolved.ttlMs : this.backgroundTtlMs;
    const age = Math.max(0, Date.now() - this.syncedAt.getTime());
    const delay = age < interval ? interval - age : interval;

    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined;
      if (this.isClosed || !this.pollingActive) return;
      this.triggerBackgroundRefresh();
      this.schedulePoll();
    }, clampTimerMs(delay));
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== undefined) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
  }
}

function validateMobileOptions(config: NexusConfig): Omit<ResolvedMobileOptions, 'appState'> & {
  appState: AppStateLike | null;
} {
  const backgroundPolling = validateBackgroundPolling(config.backgroundPolling);
  const backgroundTtlMs = validatePositiveTimer(
    'backgroundTtlMs',
    config.backgroundTtlMs,
    DEFAULT_BACKGROUND_TTL_MS,
  );
  const foregroundRefreshMinIntervalMs = validateNonNegativeTimer(
    'foregroundRefreshMinIntervalMs',
    config.foregroundRefreshMinIntervalMs,
    DEFAULT_FOREGROUND_REFRESH_MIN_INTERVAL_MS,
  );
  const storage = validateStorage(config.storage);
  const appState = validateAppState(config.appState);
  return {
    storage,
    backgroundPolling,
    backgroundTtlMs,
    foregroundRefreshMinIntervalMs,
    appState,
  };
}

function validateBackgroundPolling(value: unknown): BackgroundPollingMode {
  if (value === undefined) return 'minimal';
  if (value === 'minimal' || value === 'off') return value;
  throw new NexusConfigError('backgroundPolling', "must be 'minimal' or 'off'", value);
}

function validatePositiveTimer(option: string, value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number') {
    throw new NexusConfigError(option, 'must be a number', value);
  }
  if (!Number.isFinite(value) || value <= 0) {
    throw new NexusConfigError(option, 'must be a positive finite number', value);
  }
  if (value > MAX_TIMER_MS) {
    throw new NexusConfigError(option, `must not exceed ${MAX_TIMER_MS}`, value);
  }
  return value;
}

function validateNonNegativeTimer(option: string, value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number') {
    throw new NexusConfigError(option, 'must be a number', value);
  }
  if (!Number.isFinite(value) || value < 0) {
    throw new NexusConfigError(option, 'must be a non-negative finite number', value);
  }
  if (value > MAX_TIMER_MS) {
    throw new NexusConfigError(option, `must not exceed ${MAX_TIMER_MS}`, value);
  }
  return value;
}

function validateStorage(value: unknown): NexusStorage | undefined {
  if (value === undefined) return undefined;
  if (
    value === null ||
    typeof value !== 'object' ||
    typeof (value as { getItem?: unknown }).getItem !== 'function' ||
    typeof (value as { setItem?: unknown }).setItem !== 'function'
  ) {
    throw new NexusConfigError(
      'storage',
      'must be an object with getItem and setItem methods',
      value,
    );
  }
  return value as NexusStorage;
}

function validateAppState(value: unknown): AppStateLike | null {
  if (value === undefined) return null;
  if (
    value === null ||
    typeof value !== 'object' ||
    typeof (value as { addEventListener?: unknown }).addEventListener !== 'function'
  ) {
    throw new NexusConfigError('appState', 'must be an object with addEventListener', value);
  }
  return value as AppStateLike;
}

async function resolveDevOrigin(explicit: unknown): Promise<string> {
  if (explicit !== undefined) {
    if (typeof explicit !== 'string' || !isDevOrigin(explicit)) {
      throw new NexusConfigError(
        'devServerUrl',
        'must be an http(s) origin on loopback, RFC1918, or .local without userinfo, path, query, or fragment',
        '(redacted)',
      );
    }
    return new URL(explicit.trim()).origin;
  }
  const detected = await resolveDefaultDevServerOrigin();
  if (detected === null || !isDevOrigin(detected)) {
    throw new NexusConfigError(
      'devServerUrl',
      'could not determine a valid Metro dev-server origin - pass devServerUrl (e.g. http://10.0.2.2:8081) or run under Metro',
    );
  }
  return detected;
}

function isForegroundState(state: AppStateStatusLike): boolean {
  return state === 'active' || state === 'unknown';
}

function describeKind(value: unknown): string {
  if (value === null) return 'null';
  return Array.isArray(value) ? 'an array' : typeof value;
}
