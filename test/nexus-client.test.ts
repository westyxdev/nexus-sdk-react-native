import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_BACKGROUND_TTL_MS,
  DEFAULT_FOREGROUND_REFRESH_MIN_INTERVAL_MS,
  DEFAULT_MOBILE_TTL_MS,
  NexusClient,
  NexusConfigError,
  deriveStorageKey,
  type AppStateLike,
  type AppStateStatusLike,
  type NexusConfig,
  type NexusStorage,
} from '../src';
import { type SyncSnapshot, serializeSnapshot } from '../src/core';
import pkg from '../package.json' with { type: 'json' };

const BASE_URL = 'https://blue-ocean-a5rx7.westyx.dev';
const API_KEY = 'wxp_test_mobile_key';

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

function createMockAppState(initial: AppStateStatusLike = 'active'): AppStateLike & {
  emit(next: AppStateStatusLike): void;
  listenerCount(): number;
} {
  let state: AppStateStatusLike = initial;
  const listeners = new Set<(next: AppStateStatusLike) => void>();
  return {
    get currentState() {
      return state;
    },
    addEventListener(_type, listener) {
      listeners.add(listener);
      return {
        remove: () => {
          listeners.delete(listener);
        },
      };
    },
    emit(next) {
      state = next;
      for (const l of [...listeners]) l(next);
    },
    listenerCount: () => listeners.size,
  };
}

function syncJson(
  configs: Record<string, { value: unknown; source: string }>,
  flags: Record<string, { is_active: boolean; source: string }>,
  etag = '"etag-1"',
): Response {
  return new Response(
    JSON.stringify({
      key_type: 'pk',
      service_kind: 'frontend',
      configs,
      flags,
    }),
    { status: 200, headers: { 'Content-Type': 'application/json', ETag: etag } },
  );
}

afterEach(() => {
  vi.useRealTimers();
});

describe('NexusClient config validation', () => {
  it.each([
    ['null config', null],
    ['array config', []],
    ['string config', 'wxp_secret'],
  ])('rejects %s with NexusConfigError', async (_name, bad) => {
    await expect(NexusClient.create(bad as unknown as NexusConfig)).rejects.toThrow(
      NexusConfigError,
    );
  });

  it.each([
    ['invalid backgroundPolling', { backgroundPolling: 'always' }, 'backgroundPolling'],
    ['zero backgroundTtlMs', { backgroundTtlMs: 0 }, 'backgroundTtlMs'],
    ['NaN backgroundTtlMs', { backgroundTtlMs: Number.NaN }, 'backgroundTtlMs'],
    ['string backgroundTtlMs', { backgroundTtlMs: '1000' }, 'backgroundTtlMs'],
    ['excessive backgroundTtlMs', { backgroundTtlMs: 2_147_483_648 }, 'backgroundTtlMs'],
    ['negative foregroundRefreshMinIntervalMs', { foregroundRefreshMinIntervalMs: -1 }, 'foregroundRefreshMinIntervalMs'],
    ['string foregroundRefreshMinIntervalMs', { foregroundRefreshMinIntervalMs: '10' }, 'foregroundRefreshMinIntervalMs'],
    ['excessive foregroundRefreshMinIntervalMs', { foregroundRefreshMinIntervalMs: 2_147_483_648 }, 'foregroundRefreshMinIntervalMs'],
    ['invalid storage', { storage: { getItem: () => null } }, 'storage'],
    ['invalid appState', { appState: {} }, 'appState'],
  ])('rejects %s naming %s', async (_label, patch, expectedOption) => {
    try {
      await NexusClient.create({
        baseUrl: BASE_URL,
        apiKey: API_KEY,
        ...(patch as Partial<NexusConfig>),
      });
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(NexusConfigError);
      expect((err as NexusConfigError).option).toBe(expectedOption);
    }
  });

  it('exposes documented mobile defaults', () => {
    expect(DEFAULT_MOBILE_TTL_MS).toBe(300_000);
    expect(DEFAULT_BACKGROUND_TTL_MS).toBe(1_800_000);
    expect(DEFAULT_FOREGROUND_REFRESH_MIN_INTERVAL_MS).toBe(60_000);
  });
});

describe('NexusClient offline cache & stale-while-revalidate boot', () => {
  it('hydrates from fresh cache with 0 network calls', async () => {
    const storage = createMemoryStorage();
    const key = deriveStorageKey(BASE_URL, API_KEY);
    const cached: SyncSnapshot = {
      keyType: 'pk',
      kind: 'frontend',
      configs: new Map([['title', { value: 'Cached Hello', source: 'service' }]]),
      flags: new Map([['dark', { is_active: true, source: 'service' }]]),
      errors: [],
      syncedAt: Date.now() - 5_000,
      etag: '"etag-fresh"',
    };
    storage.data.set(key, serializeSnapshot(cached));

    const fetchSpy = vi.fn<typeof fetch>();
    const client = await NexusClient.create({
      baseUrl: BASE_URL,
      apiKey: API_KEY,
      storage,
      fetch: fetchSpy,
    });

    expect(client.hydratedFromCache).toBe(true);
    expect(client.ttlMs).toBe(DEFAULT_MOBILE_TTL_MS);
    expect(client.getConfig('title')).toBe('Cached Hello');
    expect(client.getFlag('dark')).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
    client.close();
  });

  it('hydrates from stale cache immediately and fires 1 background If-None-Match refresh', async () => {
    const storage = createMemoryStorage();
    const key = deriveStorageKey(BASE_URL, API_KEY);
    const cached: SyncSnapshot = {
      keyType: 'pk',
      kind: 'frontend',
      configs: new Map([['title', { value: 'Stale', source: 'service' }]]),
      flags: new Map(),
      errors: [],
      syncedAt: Date.now() - DEFAULT_MOBILE_TTL_MS - 10_000,
      etag: '"etag-stale"',
    };
    storage.data.set(key, serializeSnapshot(cached));

    let mode: '304' | '200' = '304';
    const seenIfNoneMatch: (string | null)[] = [];
    const fetchSpy = vi.fn<typeof fetch>((_input, init) => {
      seenIfNoneMatch.push(new Headers(init?.headers).get('If-None-Match'));
      if (mode === '304') return Promise.resolve(new Response(null, { status: 304 }));
      return Promise.resolve(
        syncJson({ title: { value: 'Fresh', source: 'service' } }, {}, '"etag-new"'),
      );
    });

    const client = await NexusClient.create({
      baseUrl: BASE_URL,
      apiKey: API_KEY,
      storage,
      fetch: fetchSpy,
    });

    expect(client.hydratedFromCache).toBe(true);
    expect(client.getConfig('title')).toBe('Stale');

    // Wait for background 304 to settle: storage should NOT be rewritten on 304
    await vi.waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
    expect(seenIfNoneMatch).toEqual(['"etag-stale"']);
    expect(storage.writes).toBe(0);

    // Explicit sync returning 200 updates config and persists once
    mode = '200';
    await client.sync();
    expect(client.getConfig('title')).toBe('Fresh');
    await vi.waitFor(() => {
      expect(storage.writes).toBe(1);
    });
    client.close();
  });

  it('performs blocking initial sync on cold boot or corrupt cache and sends X-Nexus-SDK react-native/<ver>', async () => {
    const storage = createMemoryStorage();
    const key = deriveStorageKey(BASE_URL, API_KEY);
    storage.data.set(key, '{corrupt');

    const sdkHeaders: (string | null)[] = [];
    const fetchSpy = vi.fn<typeof fetch>((_input, init) => {
      sdkHeaders.push(new Headers(init?.headers).get('X-Nexus-SDK'));
      return Promise.resolve(
        syncJson({ greeting: { value: 'Hi', source: 'service' } }, { beta: { is_active: true, source: 'service' } }),
      );
    });

    const client = await NexusClient.create({
      baseUrl: BASE_URL,
      apiKey: API_KEY,
      storage,
      fetch: fetchSpy,
    });

    expect(client.hydratedFromCache).toBe(false);
    expect(client.getConfig('greeting')).toBe('Hi');
    expect(client.getFlag('beta')).toBe(true);
    expect(sdkHeaders).toEqual([`react-native/${pkg.version}`]);
    await vi.waitFor(() => {
      expect(storage.writes).toBe(1);
    });
    client.close();
  });

  it('evicts cached snapshot on 401 halt and re-persists it when recovery returns 304', async () => {
    const storage = createMemoryStorage();
    let mode: '200' | '401' | '304' = '200';
    const fetchSpy = vi.fn<typeof fetch>(() => {
      if (mode === '401') return Promise.resolve(new Response('{}', { status: 401 }));
      if (mode === '304') return Promise.resolve(new Response(null, { status: 304 }));
      return Promise.resolve(syncJson({ a: { value: 1, source: 'service' } }, {}));
    });

    const client = await NexusClient.create({
      baseUrl: BASE_URL,
      apiKey: API_KEY,
      storage,
      fetch: fetchSpy,
    });
    await vi.waitFor(() => {
      expect(storage.writes).toBe(1);
    });

    mode = '401';
    await expect(client.sync()).rejects.toThrow();
    await vi.waitFor(() => {
      expect(storage.removals).toBe(1);
      expect(storage.data.size).toBe(0);
    });

    mode = '304';
    await client.sync();
    await vi.waitFor(() => {
      expect(storage.writes).toBe(2);
      expect(storage.data.size).toBe(1);
    });
    client.close();
  });

  it('is polling-only: connectStream() never opens /v1/stream', async () => {
    const urls: string[] = [];
    const fetchSpy = vi.fn<typeof fetch>((input) => {
      urls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      return Promise.resolve(syncJson({}, {}));
    });

    const client = await NexusClient.create({
      baseUrl: BASE_URL,
      apiKey: API_KEY,
      fetch: fetchSpy,
    });

    client.connectStream();
    expect(client.streamState).toBe('idle');
    expect(client.streamConnected).toBe(false);
    expect(urls.some((u) => u.includes('/v1/stream'))).toBe(false);
    client.close();
  });
});

describe('NexusClient AppState lifecycle and polling', () => {
  it('adjusts cadence on background/foreground and respects foregroundRefreshMinIntervalMs', async () => {
    vi.useFakeTimers();
    const appState = createMockAppState('active');
    const fetchSpy = vi.fn<typeof fetch>(() => Promise.resolve(syncJson({}, {})));

    const client = await NexusClient.create({
      baseUrl: BASE_URL,
      apiKey: API_KEY,
      ttlMs: 10_000,
      backgroundPolling: 'minimal',
      backgroundTtlMs: 60_000,
      foregroundRefreshMinIntervalMs: 5_000,
      appState,
      fetch: fetchSpy,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    client.startPolling();
    expect(appState.listenerCount()).toBe(1);

    // Move to background: foreground 10s timer should NOT fire; 60s background timer fires
    appState.emit('background');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(46_000);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // Rapid resume within cooldown (1s after sync): no immediate refresh
    await vi.advanceTimersByTimeAsync(1_000);
    appState.emit('active');
    await Promise.resolve();
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // Move back to background, wait > cooldown (6s), resume -> immediate refresh
    appState.emit('background');
    await vi.advanceTimersByTimeAsync(6_000);
    appState.emit('active');
    await vi.waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    });

    // Close removes AppState listener and prevents any further polls
    client.close();
    expect(appState.listenerCount()).toBe(0);
    appState.emit('background');
    await vi.advanceTimersByTimeAsync(120_000);
    appState.emit('active');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('pauses polling completely in background when backgroundPolling is "off"', async () => {
    vi.useFakeTimers();
    const appState = createMockAppState('active');
    const fetchSpy = vi.fn<typeof fetch>(() => Promise.resolve(syncJson({}, {})));

    const client = await NexusClient.create({
      baseUrl: BASE_URL,
      apiKey: API_KEY,
      ttlMs: 10_000,
      backgroundPolling: 'off',
      backgroundTtlMs: 20_000,
      foregroundRefreshMinIntervalMs: 5_000,
      appState,
      fetch: fetchSpy,
    });
    client.startPolling();
    appState.emit('background');

    await vi.advanceTimersByTimeAsync(300_000);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    client.stopPolling();
    expect(appState.listenerCount()).toBe(0);
    client.close();
  });
});
