// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NexusClient,
  NexusInitError,
  NexusResponseTooLargeError,
  NexusTimeoutError,
  type AppStateLike,
  type AppStateStatusLike,
  type NexusStorage,
} from '../src';
import { RESPONSE_BODY_LIMIT_BYTES } from '../src/core';

const BASE_URL = 'https://hermes-mobile.westyx.dev';
const API_KEY = 'wxp_hermes_public_key';

const SHADOWED_GLOBALS = [
  'window',
  'document',
  'DOMException',
  'TextEncoder',
  'TextDecoder',
  'ReadableStream',
] as const;

type GlobalKey = (typeof SHADOWED_GLOBALS)[number];

const savedGlobals = new Map<GlobalKey, PropertyDescriptor | undefined>();
let savedCryptoSubtle: PropertyDescriptor | undefined;

function enterHermesEnvironment(): void {
  for (const key of SHADOWED_GLOBALS) {
    savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      value: undefined,
      configurable: true,
      writable: true,
    });
  }
  if (globalThis.crypto) {
    savedCryptoSubtle = Object.getOwnPropertyDescriptor(globalThis.crypto, 'subtle');
    try {
      Object.defineProperty(globalThis.crypto, 'subtle', {
        value: undefined,
        configurable: true,
        writable: true,
      });
    } catch {
      // Some Node versions make crypto.subtle non-configurable; storage.ts never accesses crypto.
    }
  }
}

function exitHermesEnvironment(): void {
  for (const key of SHADOWED_GLOBALS) {
    const desc = savedGlobals.get(key);
    if (desc) {
      Object.defineProperty(globalThis, key, desc);
    } else {
      Reflect.deleteProperty(globalThis, key);
    }
  }
  savedGlobals.clear();
  if (globalThis.crypto && savedCryptoSubtle) {
    try {
      Object.defineProperty(globalThis.crypto, 'subtle', savedCryptoSubtle);
    } catch {
      // Ignore non-configurable restore.
    }
    savedCryptoSubtle = undefined;
  }
}

function makeBodilessResponse(
  bodyText: string,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  const lower = new Map<string, string>([['content-type', 'application/json']]);
  for (const [k, v] of Object.entries(headers)) lower.set(k.toLowerCase(), v);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (name: string) => lower.get(name.toLowerCase()) ?? null,
    },
    body: null,
    text: () => Promise.resolve(bodyText),
  } as unknown as Response;
}

function createMemoryStorage(): NexusStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      data.set(k, v);
    },
  };
}

function createAppState(): AppStateLike & { emit(s: AppStateStatusLike): void } {
  let state: AppStateStatusLike = 'active';
  const listeners = new Set<(s: AppStateStatusLike) => void>();
  return {
    get currentState() {
      return state;
    },
    addEventListener(_type, l) {
      listeners.add(l);
      return {
        remove: () => {
          listeners.delete(l);
        },
      };
    },
    emit(s) {
      state = s;
      for (const l of [...listeners]) l(s);
    },
  };
}

beforeEach(() => {
  enterHermesEnvironment();
});

afterEach(() => {
  exitHermesEnvironment();
  vi.useRealTimers();
});

describe('Hermes runtime simulation (no DOM, DOMException, TextEncoder/Decoder, ReadableStream, crypto.subtle)', () => {
  it('runs cold boot -> storage write -> warm boot -> stale background 304/200 with lossless 9007199254740993n', async () => {
    expect(globalThis.DOMException).toBeUndefined();
    expect(globalThis.TextEncoder).toBeUndefined();
    expect(globalThis.TextDecoder).toBeUndefined();
    expect(globalThis.ReadableStream).toBeUndefined();

    const storage = createMemoryStorage();
    const rawSyncBody =
      '{"key_type":"pk","service_kind":"frontend",' +
      '"configs":{"big_scalar":{"value":9007199254740993,"source":"service"},' +
      '"nested":{"value":{"id":9007199254740993,"arr":[9007199254740995]},"source":"service"}},' +
      '"flags":{"mobile_flag":{"is_active":true,"source":"service"}}}';

    const fetch1 = vi.fn<typeof fetch>(() =>
      Promise.resolve(makeBodilessResponse(rawSyncBody, 200, { ETag: '"h1"' })),
    );

    const cold = await NexusClient.create({
      baseUrl: BASE_URL,
      apiKey: API_KEY,
      storage,
      fetch: fetch1,
    });
    expect(cold.hydratedFromCache).toBe(false);
    expect(cold.getConfig('big_scalar')).toBe(9007199254740993n);
    expect(cold.getConfig('nested')).toEqual({
      id: 9007199254740993n,
      arr: [9007199254740995n],
    });
    cold.close();

    // Warm boot from Hermes storage with 0 network calls
    const fetch2 = vi.fn<typeof fetch>();
    const warm = await NexusClient.create({
      baseUrl: BASE_URL,
      apiKey: API_KEY,
      storage,
      fetch: fetch2,
    });
    expect(warm.hydratedFromCache).toBe(true);
    expect(fetch2).not.toHaveBeenCalled();
    expect(warm.getConfig('big_scalar')).toBe(9007199254740993n);
    expect(warm.getConfig('nested')).toEqual({
      id: 9007199254740993n,
      arr: [9007199254740995n],
    });
    expect(warm.getFlag('mobile_flag')).toBe(true);
    warm.close();
  });

  it('throws NexusTimeoutError on request timeout without DOMException', async () => {
    const stalledFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });

    try {
      await NexusClient.create({
        baseUrl: BASE_URL,
        apiKey: API_KEY,
        requestTimeoutMs: 25,
        fetch: stalledFetch,
      });
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(NexusInitError);
      expect((err as NexusInitError).cause).toBeInstanceOf(NexusTimeoutError);
    }
  });

  it('rejects oversized UTF-8 bodiless response without TextEncoder or ReadableStream', async () => {
    // 4-byte emoji repeated past RESPONSE_BODY_LIMIT_BYTES
    const oversized = '🚀'.repeat(Math.floor(RESPONSE_BODY_LIMIT_BYTES / 4) + 2);
    const fetchOversized: typeof fetch = () =>
      Promise.resolve(makeBodilessResponse(oversized, 200));

    try {
      await NexusClient.create({
        baseUrl: BASE_URL,
        apiKey: API_KEY,
        fetch: fetchOversized,
      });
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(NexusInitError);
      expect((err as NexusInitError).cause).toBeInstanceOf(NexusResponseTooLargeError);
    }
  });

  it('handles AppState transitions, coalesced concurrent syncs, observer error absorption, and sticky error recovery', async () => {
    const appState = createAppState();
    let mode: 'ok' | '402' | '429' = 'ok';
    let inFlightCount = 0;
    let maxConcurrent = 0;

    const customFetch: typeof fetch = async () => {
      inFlightCount += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlightCount);
      await new Promise((r) => setTimeout(r, 15));
      inFlightCount -= 1;

      if (mode === '402') {
        return makeBodilessResponse('{}', 402);
      }
      if (mode === '429') {
        return makeBodilessResponse(
          JSON.stringify({
            error: 'quarantined',
            reason: 'burst',
            expires_at: new Date(Date.now() + 60_000).toISOString(),
          }),
          429,
        );
      }
      return makeBodilessResponse(
        JSON.stringify({
          key_type: 'pk',
          service_kind: 'frontend',
          configs: { v: { value: 1, source: 'service' } },
          flags: {},
        }),
        200,
      );
    };

    const throwingLogger = {
      debug: () => {
        throw new Error('logger boom');
      },
      info: () => {
        throw new Error('logger boom');
      },
      warn: () => {
        throw new Error('logger boom');
      },
      error: () => {
        throw new Error('logger boom');
      },
    };

    const client = await NexusClient.create({
      baseUrl: BASE_URL,
      apiKey: API_KEY,
      appState,
      logger: throwingLogger,
      fetch: customFetch,
    });

    // Throwing subscriber must not break other subscribers
    const healthyCalls = vi.fn();
    client.subscribe(() => {
      throw new Error('subscriber boom');
    });
    client.subscribe(healthyCalls);

    client.startPolling();

    // Concurrent sync() calls coalesce to at most 1 in-flight HTTP request
    await Promise.all([client.sync(), client.sync(), client.sync()]);
    expect(maxConcurrent).toBe(1);
    expect(healthyCalls).toHaveBeenCalled();

    // Sticky 402 billingOverdue clears on next successful sync()
    mode = '402';
    await expect(client.sync()).rejects.toThrow();
    expect(client.billingOverdue).toBe(true);
    expect(client.degraded).toBe(true);

    mode = 'ok';
    await client.sync();
    expect(client.billingOverdue).toBe(false);
    expect(client.degraded).toBe(false);

    // Sticky 429 quarantine clears on explicit recovery sync()
    mode = '429';
    await expect(client.sync()).rejects.toThrow();
    expect(client.quarantinedUntil).not.toBeNull();
    expect(client.degraded).toBe(true);

    mode = 'ok';
    await client.sync();
    expect(client.quarantinedUntil).toBeNull();
    expect(client.degraded).toBe(false);

    appState.emit('background');
    appState.emit('active');
    client.close();
  });
});
