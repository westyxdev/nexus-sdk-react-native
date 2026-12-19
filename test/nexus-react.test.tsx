import { act, cleanup, render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NexusNotInitializedError,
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
  type NexusConfig,
} from '../src';
import { configSignature, fingerprint } from '../src/config-signature';
import { sameValue } from '../src/equality';

const BASE_URL = 'https://blue-ocean-a5rx7.westyx.dev';
const API_KEY = 'wxp_react_native_test';

function makeFetch(
  configs: Record<string, { value: unknown; source: string }>,
  flags: Record<string, { is_active: boolean; source: string }>,
): typeof fetch {
  return (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/v1/flags/evaluate-ab')) {
      return Promise.resolve(
        new Response(JSON.stringify({ results: { exp: true } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
    return Promise.resolve(
      new Response(
        JSON.stringify({
          key_type: 'pk',
          service_kind: 'frontend',
          configs,
          flags,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json', ETag: '"e1"' } },
      ),
    );
  };
}

afterEach(() => {
  cleanup();
});

describe('NexusProvider and hooks', () => {
  it('throws NexusNotInitializedError when hooks are called outside NexusProvider', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    function Orphan() {
      useNexus();
      return null;
    }
    try {
      expect(() => render(<Orphan />)).toThrow(NexusNotInitializedError);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('renders loadingFallback, then children with values and status hooks (including StrictMode)', async () => {
    const customFetch = makeFetch(
      { greeting: { value: 'Hello RN', source: 'service' }, nested: { value: { a: 1 }, source: 'service' } },
      { feature_x: { is_active: true, source: 'service' } },
    );

    let capturedEval: ReturnType<typeof useEvaluateAB> | undefined;
    let capturedSync: ReturnType<typeof useNexusSync> | undefined;

    function Consumer() {
      const greeting = useConfig<string>('greeting');
      const flag = useFlag('feature_x', false);
      const kind = useNexusKind();
      const syncedAt = useNexusSyncedAt();
      const errors = useNexusSyncErrors();
      const degraded = useNexusDegraded();
      const overdue = useNexusBillingOverdue();
      const quarantine = useNexusQuarantinedUntil();
      const halt = useNexusHaltReason();
      const hydrated = useNexusHydratedFromCache();
      capturedEval = useEvaluateAB();
      capturedSync = useNexusSync();

      return (
        <div>
          <span data-testid="greeting">{greeting}</span>
          <span data-testid="flag">{String(flag)}</span>
          <span data-testid="kind">{kind}</span>
          <span data-testid="synced">{String(syncedAt > 0)}</span>
          <span data-testid="meta">
            {`${errors.length}:${String(degraded)}:${String(overdue)}:${String(quarantine)}:${String(halt)}:${String(hydrated)}`}
          </span>
        </div>
      );
    }

    render(
      <StrictMode>
        <NexusProvider
          config={{ baseUrl: BASE_URL, apiKey: API_KEY, fetch: customFetch }}
          loadingFallback={<span data-testid="loading">Loading...</span>}
        >
          <Consumer />
        </NexusProvider>
      </StrictMode>,
    );

    expect(screen.getByTestId('loading').textContent).toBe('Loading...');
    expect((await screen.findByTestId('greeting')).textContent).toBe('Hello RN');
    expect(screen.getByTestId('flag').textContent).toBe('true');
    expect(screen.getByTestId('kind').textContent).toBe('frontend');
    expect(screen.getByTestId('synced').textContent).toBe('true');
    expect(screen.getByTestId('meta').textContent).toBe('0:false:false:null:null:false');

    await act(async () => {
      await capturedSync!();
      const res = await capturedEval!(['exp'], 'user-1');
      expect(res).toEqual({ exp: true });
    });
  });

  it('renders onError fallback when startup fails', async () => {
    const failingFetch: typeof fetch = () => Promise.reject(new Error('offline'));
    render(
      <NexusProvider
        config={{ baseUrl: BASE_URL, apiKey: API_KEY, fetch: failingFetch }}
        onError={(err) => <span data-testid="err">{err.message}</span>}
      >
        <span>never</span>
      </NexusProvider>,
    );

    expect((await screen.findByTestId('err')).textContent).toContain('initial sync');
  });

  it('recreates client when config signature changes', async () => {
    let calls = 0;
    const customFetch: typeof fetch = () => {
      calls += 1;
      return Promise.resolve(
        new Response(
          JSON.stringify({
            key_type: 'pk',
            service_kind: 'frontend',
            configs: { call: { value: calls, source: 'service' } },
            flags: {},
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    };

    function ReadCall() {
      const call = useConfig<number>('call');
      return <span data-testid="call">{String(call)}</span>;
    }

    const { rerender } = render(
      <NexusProvider config={{ baseUrl: BASE_URL, apiKey: API_KEY, ttlMs: 10_000, fetch: customFetch }}>
        <ReadCall />
      </NexusProvider>,
    );
    expect((await screen.findByTestId('call')).textContent).toBe('1');

    rerender(
      <NexusProvider config={{ baseUrl: BASE_URL, apiKey: API_KEY, ttlMs: 20_000, fetch: customFetch }}>
        <ReadCall />
      </NexusProvider>,
    );
    expect((await screen.findByTestId('call')).textContent).toBe('2');
  });
});

describe('configSignature and sameValue', () => {
  it('detects changes to mobile config fields without exposing raw apiKey', () => {
    const base: NexusConfig = {
      baseUrl: BASE_URL,
      apiKey: API_KEY,
      ttlMs: 300_000,
      backgroundPolling: 'minimal',
      backgroundTtlMs: 1_800_000,
      foregroundRefreshMinIntervalMs: 60_000,
    };
    const sig1 = configSignature(base);
    expect(sig1).not.toContain(API_KEY);
    expect(sig1).toBe(configSignature({ ...base }));
    expect(sig1).not.toBe(configSignature({ ...base, backgroundPolling: 'off' }));
    expect(sig1).not.toBe(configSignature({ ...base, backgroundTtlMs: 900_000 }));
    expect(sig1).not.toBe(configSignature({ ...base, foregroundRefreshMinIntervalMs: 10_000 }));
    expect(configSignature(null)).toBe('invalid');
    expect(fingerprint('wxp_a')).not.toBe(fingerprint('wxp_b'));
  });

  it('compares nested objects, arrays, and bigints deeply', () => {
    expect(sameValue({ a: [1, 9007199254740993n] }, { a: [1, 9007199254740993n] })).toBe(true);
    expect(sameValue({ a: [1, 9007199254740993n] }, { a: [1, 9007199254740994n] })).toBe(false);
    expect(sameValue([1, 2], [1])).toBe(false);
    expect(sameValue({ a: 1 }, { b: 1 })).toBe(false);
    expect(sameValue(null, {})).toBe(false);
  });
});
