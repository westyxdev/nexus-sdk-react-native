import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NexusClient,
  NexusConfigError,
  NexusProvider,
  deriveStorageKey,
  useNexus,
  useNexusConnectionState,
  useNexusDegraded,
  useNexusHasLiveSync,
  useNexusHydratedFromCache,
  useNexusLastSyncError,
  useNexusSnapshotSource,
  type AppStateLike,
  type AppStateStatusLike,
  type NexusStorage,
} from '../src';
import { configSignature } from '../src/config-signature';
import { type SyncSnapshot, serializeSnapshot } from '../src/core';
import { sameValue } from '../src/equality';

const BASE_URL = 'https://blue-ocean-a5rx7.westyx.dev';
const API_KEY = 'wxp_m101_mobile_key';

function urlOf(input: unknown): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return (input as Request).url;
}

function makeSnapshot(etag = '"v1"', syncedAt = Date.now()): SyncSnapshot {
  return {
    keyType: 'pk',
    kind: 'frontend',
    configs: new Map([['title', { value: 'cached', source: 'service' }]]),
    flags: new Map([['flag.a', { is_active: true, source: 'service' }]]),
    errors: Object.freeze([]),
    syncedAt,
    etag,
  };
}

function createMemoryStorage(): NexusStorage & {
  data: Map<string, string>;
  writes: number;
  removals: number;
} {
  const data = new Map<string, string>();
  const store = {
    data,
    writes: 0,
    removals: 0,
    getItem: (key: string) => Promise.resolve(data.get(key) ?? null),
    setItem: (key: string, value: string) => {
      store.writes += 1;
      data.set(key, value);
      return Promise.resolve();
    },
    removeItem: (key: string) => {
      store.removals += 1;
      data.delete(key);
      return Promise.resolve();
    },
  };
  return store;
}

function createAppState(): AppStateLike & {
  emit(next: AppStateStatusLike): void;
} {
  let listener: ((state: AppStateStatusLike) => void) | null = null;
  const state: AppStateLike & { emit(next: AppStateStatusLike): void } = {
    currentState: 'active',
    addEventListener: (_type, cb) => {
      listener = cb;
      return {
        remove: () => {
          if (listener === cb) listener = null;
        },
      };
    },
    emit: (next) => {
      (state as { currentState: AppStateStatusLike }).currentState = next;
      listener?.(next);
    },
  };
  return state;
}

function syncOk(value = 'live', etag = '"v2"'): Response {
  return new Response(
    JSON.stringify({
      key_type: 'pk',
      service_kind: 'frontend',
      configs: { title: { value, source: 'service' } },
      flags: { 'flag.a': { is_active: true, source: 'service' } },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json', ETag: etag } },
  );
}

function notModified(etag = '"v1"'): Response {
  return {
    status: 304,
    headers: new Headers({ ETag: etag }),
    body: null,
    text: () => Promise.resolve(''),
    json: () => Promise.resolve({}),
  } as unknown as Response;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.doUnmock('react-native');
  vi.resetModules();
});

describe('M101 #692 snapshot source tracking', () => {
  it('cold boot starts with snapshotSource network and hasLiveSync true', async () => {
    const client = await NexusClient.create({
      baseUrl: BASE_URL,
      apiKey: API_KEY,
      fetch: () => Promise.resolve(syncOk()),
    });
    expect(client.hydratedFromCache).toBe(false);
    expect(client.snapshotSource).toBe('network');
    expect(client.hasLiveSync).toBe(true);
    client.close();
  });

  it('hydrated boot starts as cache and transitions on both 200 and 304 while keeping hydratedFromCache true', async () => {
    for (const mode of ['200', '304'] as const) {
      const storage = createMemoryStorage();
      const key = deriveStorageKey(BASE_URL, API_KEY);
      await storage.setItem(key, serializeSnapshot(makeSnapshot('"v1"', Date.now())));
      const writesBefore = storage.writes;

      const fetchFn: typeof fetch = () =>
        Promise.resolve(mode === '200' ? syncOk('fresh', '"v2"') : notModified('"v1"'));

      const client = await NexusClient.create({
        baseUrl: BASE_URL,
        apiKey: API_KEY,
        storage,
        fetch: fetchFn,
      });

      expect(client.hydratedFromCache).toBe(true);
      expect(client.snapshotSource).toBe('cache');
      expect(client.hasLiveSync).toBe(false);

      await client.sync();
      expect(client.hydratedFromCache).toBe(true);
      expect(client.snapshotSource).toBe('network');
      expect(client.hasLiveSync).toBe(true);

      await Promise.resolve();
      expect(storage.writes).toBe(mode === '200' ? writesBefore + 1 : writesBefore);
      client.close();
    }
  });

  it('updates useNexusSnapshotSource and useNexusHasLiveSync reactively', async () => {
    const storage = createMemoryStorage();
    const key = deriveStorageKey(BASE_URL, API_KEY);
    await storage.setItem(key, serializeSnapshot(makeSnapshot('"v1"', Date.now())));

    let clientRef: NexusClient | undefined;
    function Status() {
      clientRef = useNexus();
      return (
        <div>
          <span data-testid="hydrated">{String(useNexusHydratedFromCache())}</span>
          <span data-testid="source">{useNexusSnapshotSource()}</span>
          <span data-testid="live">{String(useNexusHasLiveSync())}</span>
        </div>
      );
    }

    render(
      <NexusProvider
        config={{
          baseUrl: BASE_URL,
          apiKey: API_KEY,
          storage,
          fetch: () => Promise.resolve(notModified('"v1"')),
        }}
      >
        <Status />
      </NexusProvider>,
    );

    expect(await screen.findByTestId('source')).toHaveProperty('textContent', 'cache');
    expect(screen.getByTestId('live').textContent).toBe('false');
    expect(screen.getByTestId('hydrated').textContent).toBe('true');

    await act(async () => {
      await clientRef!.sync();
    });

    expect(screen.getByTestId('source').textContent).toBe('network');
    expect(screen.getByTestId('live').textContent).toBe('true');
    expect(screen.getByTestId('hydrated').textContent).toBe('true');
  });
});

describe('M101 #691 transport errors and connectivity hooks', () => {
  it('sameValue treats distinct Error instances as unequal', () => {
    const err = new Error('same');
    expect(sameValue(err, err)).toBe(true);
    expect(sameValue(new Error('a'), new Error('a'))).toBe(false);
    expect(sameValue(new Error('a'), {})).toBe(false);
  });

  it('re-renders on distinct consecutive errors, keeps degraded false and hasLiveSync true, and skips redundant storage writes', async () => {
    vi.useFakeTimers();
    const storage = createMemoryStorage();
    let mode: 'ok' | 'err1' | 'err2' | '304' = 'ok';
    let fetchCount = 0;
    const appState = createAppState();

    const fetchFn: typeof fetch = () => {
      fetchCount += 1;
      if (mode === 'err1') return Promise.reject(new TypeError('offline one'));
      if (mode === 'err2') return Promise.reject(new TypeError('offline two'));
      if (mode === '304') return Promise.resolve(notModified('"v2"'));
      return Promise.resolve(syncOk('live', '"v2"'));
    };

    const seenErrors: (string | null)[] = [];
    let clientRef: NexusClient | undefined;
    function Status() {
      clientRef = useNexus();
      const err = useNexusLastSyncError();
      const state = useNexusConnectionState();
      const degraded = useNexusDegraded();
      const live = useNexusHasLiveSync();
      seenErrors.push(err?.message ?? null);
      return (
        <div>
          <span data-testid="err">{err?.message ?? 'none'}</span>
          <span data-testid="state">{state}</span>
          <span data-testid="degraded">{String(degraded)}</span>
          <span data-testid="live">{String(live)}</span>
        </div>
      );
    }

    render(
      <NexusProvider
        config={{
          baseUrl: BASE_URL,
          apiKey: API_KEY,
          storage,
          appState,
          foregroundRefreshMinIntervalMs: 0,
          fetch: fetchFn,
        }}
      >
        <Status />
      </NexusProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByTestId('state').textContent).toBe('online');
    const writesAfterBoot = storage.writes;

    mode = 'err1';
    await act(async () => {
      await clientRef!.sync().catch(() => undefined);
    });
    expect(screen.getByTestId('state').textContent).toBe('offline');
    expect(screen.getByTestId('err').textContent).toBe('offline one');
    expect(screen.getByTestId('degraded').textContent).toBe('false');
    expect(screen.getByTestId('live').textContent).toBe('true');

    mode = 'err2';
    await act(async () => {
      await clientRef!.sync().catch(() => undefined);
    });
    expect(screen.getByTestId('err').textContent).toBe('offline two');
    expect(seenErrors).toContain('offline one');
    expect(seenErrors).toContain('offline two');
    expect(storage.writes).toBe(writesAfterBoot);

    // Foreground resume still refreshes while offline once backoff expires (without firing background timers).
    mode = '304';
    appState.emit('background');
    vi.setSystemTime(Date.now() + 10_000);
    const beforeResume = fetchCount;
    await act(async () => {
      appState.emit('active');
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchCount).toBe(beforeResume + 1);
    expect(screen.getByTestId('state').textContent).toBe('online');
    expect(screen.getByTestId('err').textContent).toBe('none');
  });
});

describe('M101 #690 keyless mobile dev sessions', () => {
  it('changes configSignature when devServerUrl changes', () => {
    const a = configSignature({ devServerUrl: 'http://10.0.2.2:8081' });
    const b = configSignature({ devServerUrl: 'http://192.168.1.42:8081' });
    expect(a).not.toBe(b);
  });

  it('fails closed when __DEV__ is not true', async () => {
    vi.stubGlobal('__DEV__', false);
    await expect(
      NexusClient.create({ devServerUrl: 'http://10.0.2.2:8081' }),
    ).rejects.toBeInstanceOf(NexusConfigError);
  });

  it('bootstraps from explicit devServerUrl in __DEV__ mode and skips storage', async () => {
    vi.stubGlobal('__DEV__', true);
    const storage = createMemoryStorage();
    const calls: string[] = [];
    const fetchFn: typeof fetch = (input) => {
      const url = urlOf(input);
      calls.push(url);
      if (url === 'http://10.0.2.2:8081/__westyx/session') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              endpoint: '/__westyx/api',
              token: 'mobile-dev-token',
              expires_at: new Date(Date.now() + 3_600_000).toISOString(),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      return Promise.resolve(syncOk('dev-live', '"d1"'));
    };

    const client = await NexusClient.create({
      devServerUrl: 'http://10.0.2.2:8081',
      storage,
      fetch: fetchFn,
    });

    expect(calls).toEqual([
      'http://10.0.2.2:8081/__westyx/session',
      'http://10.0.2.2:8081/__westyx/api/v1/sync',
    ]);
    expect(client.getConfig('title')).toBe('dev-live');
    expect(storage.writes).toBe(0);
    client.close();
  });

  it('derives origin from NativeModules.SourceCode.scriptURL when devServerUrl is omitted', async () => {
    vi.stubGlobal('__DEV__', true);
    vi.doMock('react-native', () => ({
      NativeModules: {
        SourceCode: { scriptURL: 'http://192.168.1.42:8081/index.bundle?platform=ios' },
      },
    }));
    const calls: string[] = [];
    const { NexusClient: MockedClient } = await import('../src/nexus-client');
    const client = await MockedClient.create({
      fetch: (input) => {
        const url = urlOf(input);
        calls.push(url);
        if (url === 'http://192.168.1.42:8081/__westyx/session') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                endpoint: BASE_URL,
                token: 'ios-dev-token',
                expires_at: new Date(Date.now() + 3_600_000).toISOString(),
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        return Promise.resolve(syncOk('ios-live', '"i1"'));
      },
    });
    expect(calls).toEqual([
      'http://192.168.1.42:8081/__westyx/session',
      `${BASE_URL}/v1/sync`,
    ]);
    expect(client.getConfig('title')).toBe('ios-live');
    client.close();
  });

  it('derives origin from SourceCode.getConstants().scriptURL (New Architecture TurboModule)', async () => {
    vi.stubGlobal('__DEV__', true);
    vi.doMock('react-native', () => ({
      NativeModules: {
        SourceCode: {
          getConstants: () => ({ scriptURL: 'http://192.168.1.55:8081/index.bundle?platform=android' }),
        },
      },
    }));
    const calls: string[] = [];
    const { NexusClient: MockedClient } = await import('../src/nexus-client');
    const client = await MockedClient.create({
      fetch: (input) => {
        const url = urlOf(input);
        calls.push(url);
        if (url === 'http://192.168.1.55:8081/__westyx/session') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                endpoint: BASE_URL,
                token: 'turbo-dev-token',
                expires_at: new Date(Date.now() + 3_600_000).toISOString(),
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        return Promise.resolve(syncOk('turbo-live', '"t1"'));
      },
    });
    expect(calls).toEqual([
      'http://192.168.1.55:8081/__westyx/session',
      `${BASE_URL}/v1/sync`,
    ]);
    expect(client.getConfig('title')).toBe('turbo-live');
    client.close();
  });

  it('fails closed for invalid explicit devServerUrl', async () => {
    vi.stubGlobal('__DEV__', true);
    await expect(
      NexusClient.create({ devServerUrl: 'http://public.example.com:8081' }),
    ).rejects.toBeInstanceOf(NexusConfigError);
  });
});
