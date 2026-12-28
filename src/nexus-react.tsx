import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import {
  NexusClosedError,
  type NexusConnectionState,
  type NexusHaltReason,
  type NexusSyncError,
} from './core';
import { configSignature } from './config-signature';
import { sameValue } from './equality';
import { NexusClient, type NexusConfig, type NexusSnapshotSource } from './nexus-client';
import { NexusNotInitializedError } from './nexus-errors';

const NexusContext = createContext<NexusClient | null>(null);

/** The provider's initialisation state. */
export type NexusProviderStatus =
  | { status: 'loading' }
  | { status: 'ready'; client: NexusClient }
  | { status: 'error'; error: Error };

export interface NexusProviderProps {
  /**
   * Client configuration. Adapter references (`storage`, `fetch`, `logger`, `appState`) are read
   * when the client is created; remount the provider to swap them.
   */
  readonly config: NexusConfig;
  /** Children, rendered once the client is ready (hydrated from cache or synced). */
  readonly children?: ReactNode;
  /** Rendered while startup is in flight. Defaults to nothing. */
  readonly loadingFallback?: ReactNode;
  /**
   * Rendered if startup fails. When absent the error is re-thrown so a React
   * error boundary can handle it.
   */
  readonly onError?: (error: Error) => ReactNode;
}

/**
 * Creates a polling-only `NexusClient`, starts `AppState`-aware polling on mount,
 * and closes it on unmount.
 */
export function NexusProvider({
  config,
  children,
  loadingFallback = null,
  onError,
}: NexusProviderProps) {
  const [state, setState] = useState<NexusProviderStatus>({ status: 'loading' });
  const signature = configSignature(config);
  const [activeSignature, setActiveSignature] = useState(signature);

  if (activeSignature !== signature) {
    setActiveSignature(signature);
    setState({ status: 'loading' });
  }

  useEffect(() => {
    const controller = new AbortController();
    let created: NexusClient | null = null;

    NexusClient.create(config, controller.signal)
      .then((client) => {
        if (controller.signal.aborted) {
          client.close();
          return;
        }
        created = client;
        client.startPolling();
        setState({ status: 'ready', client });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setState({
          status: 'error',
          error: err instanceof Error ? err : new Error(String(err)),
        });
      });

    return () => {
      controller.abort();
      const closing = created;
      if (closing === null) return;
      closing.close();
      setState((current) =>
        current.status === 'ready' && current.client === closing ? { status: 'loading' } : current,
      );
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);

  if (state.status === 'loading' || (state.status === 'ready' && state.client.isClosed)) {
    return <>{loadingFallback}</>;
  }

  if (state.status === 'error') {
    if (onError) return <>{onError(state.error)}</>;
    throw state.error;
  }

  return <NexusContext.Provider value={state.client}>{children}</NexusContext.Provider>;
}

/**
 * Returns the `NexusClient` from the nearest `<NexusProvider>`.
 *
 * @throws {NexusNotInitializedError} When called outside a `<NexusProvider>`.
 */
export function useNexus(): NexusClient {
  const client = useContext(NexusContext);
  if (!client) {
    throw new NexusNotInitializedError();
  }
  return client;
}

class HeldRead<T> {
  private held: { value: T } | null = null;

  constructor(
    private readonly client: NexusClient,
    private readonly select: (client: NexusClient) => T,
  ) {}

  readonly read = (): T => {
    const next = this.select(this.client);
    if (this.held !== null && sameValue(this.held.value, next)) return this.held.value;
    this.held = { value: next };
    return next;
  };
}

function useNexusValue<T>(select: (client: NexusClient) => T): T {
  const client = useNexus();
  const subscribe = useCallback(
    (onStoreChange: () => void) => client.subscribe(onStoreChange),
    [client],
  );
  const getSnapshot = useMemo(() => new HeldRead(client, select).read, [client, select]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** The resolved value of a config key, or `undefined` when absent. */
export function useConfig<T = unknown>(key: string): T | undefined {
  const select = useCallback((client: NexusClient) => client.getConfigAs<T>(key), [key]);
  return useNexusValue(select);
}

/** The `is_active` state of a feature flag, or `defaultValue` when absent. */
export function useFlag(key: string, defaultValue = false): boolean {
  const select = useCallback(
    (client: NexusClient) => client.getFlag(key, defaultValue),
    [key, defaultValue],
  );
  return useNexusValue(select);
}

/** The timestamp of the last successful sync, in epoch milliseconds. */
export function useNexusSyncedAt(): number {
  return useNexusValue(selectSyncedAt);
}

/** The service kind the server reported: `"backend"`, `"frontend"`, `"shared"`, or `""`. */
export function useNexusKind(): string {
  return useNexusValue(selectKind);
}

/** `true` while the server is answering HTTP 402 for this tenant. */
export function useNexusBillingOverdue(): boolean {
  return useNexusValue(selectBillingOverdue);
}

/** `true` while reads are served from a snapshot the client cannot currently refresh. */
export function useNexusDegraded(): boolean {
  return useNexusValue(selectDegraded);
}

/** Why background refresh has stopped (`'service_locked'`, `'unauthorized'`, ...), or `null`. */
export function useNexusHaltReason(): NexusHaltReason | null {
  return useNexusValue(selectHaltReason);
}

/** Epoch timestamp in milliseconds until which HTTP 429 quarantine holds refresh, or `null`. */
export function useNexusQuarantinedUntil(): number | null {
  return useNexusValue(selectQuarantinedUntil);
}

/** Resources the server reported it left out of the last payload. */
export function useNexusSyncErrors(): readonly NexusSyncError[] {
  return useNexusValue(selectSyncErrors);
}

/** `true` when the client booted from offline `storage` instead of a blocking network sync. */
export function useNexusHydratedFromCache(): boolean {
  return useNexus().hydratedFromCache;
}

/** Whether the active snapshot came from offline `'cache'` or a live `'network'` sync (200 or 304). */
export function useNexusSnapshotSource(): NexusSnapshotSource {
  return useNexusValue(selectSnapshotSource);
}

/** `true` once a live `GET /v1/sync` (200 or 304) has succeeded in this client's lifetime. */
export function useNexusHasLiveSync(): boolean {
  return useNexusValue(selectHasLiveSync);
}

/** Most recent transport, timeout, 5xx, oversized, or invalid-JSON sync error, or `null`. */
export function useNexusLastSyncError(): Error | null {
  return useNexusValue(selectLastSyncError);
}

/** Overall sync connectivity state (`'online' | 'offline' | 'degraded'`). */
export function useNexusConnectionState(): NexusConnectionState {
  return useNexusValue(selectConnectionState);
}

/** A stable callback that refreshes the cache from `GET /v1/sync`. */
export function useNexusSync(): () => Promise<void> {
  const client = useNexus();
  return useCallback(() => client.sync(), [client]);
}

/** A stable callback that evaluates flags through the AB Testing endpoint. */
export function useEvaluateAB(): (
  keys: string[],
  userId: string,
  attributes?: Record<string, string>,
  signal?: AbortSignal,
) => Promise<Record<string, boolean>> {
  const client = useNexus();
  const controllers = useRef<Set<AbortController> | null>(null);
  controllers.current ??= new Set<AbortController>();
  const disposed = useRef(false);

  useEffect(() => {
    disposed.current = false;
    const pending = (controllers.current ??= new Set<AbortController>());
    return () => {
      disposed.current = true;
      for (const controller of pending) controller.abort();
      pending.clear();
    };
  }, []);

  return useCallback(
    async (keys, userId, attributes, signal) => {
      if (signal?.aborted) throw abortErrorOf(signal);
      if (disposed.current) {
        await Promise.resolve();
        if (disposed.current) throw new NexusClosedError();
        if (signal?.aborted) throw abortErrorOf(signal);
      }

      const pending = (controllers.current ??= new Set<AbortController>());
      const controller = new AbortController();
      const forward = (): void => {
        controller.abort(signal ? abortErrorOf(signal) : undefined);
      };
      signal?.addEventListener('abort', forward, { once: true });
      pending.add(controller);
      try {
        return await client.evaluateAB(keys, userId, attributes ?? {}, controller.signal);
      } finally {
        signal?.removeEventListener('abort', forward);
        pending.delete(controller);
      }
    },
    [client],
  );
}

/** Falls back to a plain `AbortError` when the runtime's `AbortSignal` omits `reason` (e.g. `abort-controller@3`). */
function abortErrorOf(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

const selectSyncedAt = (client: NexusClient): number => client.syncedAt.getTime();
const selectKind = (client: NexusClient): string => client.kind;
const selectBillingOverdue = (client: NexusClient): boolean => client.billingOverdue;
const selectDegraded = (client: NexusClient): boolean => client.degraded;
const selectHaltReason = (client: NexusClient): NexusHaltReason | null => client.haltReason;
const selectQuarantinedUntil = (client: NexusClient): number | null =>
  client.quarantinedUntil ? client.quarantinedUntil.getTime() : null;
const selectSyncErrors = (client: NexusClient): readonly NexusSyncError[] => client.syncErrors;
const selectSnapshotSource = (client: NexusClient): NexusSnapshotSource => client.snapshotSource;
const selectHasLiveSync = (client: NexusClient): boolean => client.hasLiveSync;
const selectLastSyncError = (client: NexusClient): Error | null => client.lastSyncError;
const selectConnectionState = (client: NexusClient): NexusConnectionState => client.connectionState;
