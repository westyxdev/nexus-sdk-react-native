import { afterEach, describe, expect, it } from 'vitest';
import {
  ErrorCode,
  StandardResolutionReasons,
  type EvaluationContext,
  type Logger,
} from '@openfeature/web-sdk';
import { NexusClient, type NexusStorage } from '../../src/index';
import { createOpenFeatureProvider } from './provider';

const ctx: EvaluationContext = {};
const logger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

const SYNC_BODY =
  `{"synced_at":"${new Date().toISOString()}","key_type":"pk","service_kind":"frontend",` +
  '"configs":{"theme":{"value":{"dark":true,"tags":["a"]},"source":"service"},' +
  '"big_scalar":{"value":9007199254740993,"source":"service"},' +
  '"limits":{"value":{"max":9007199254740993,"tiers":[1,9007199254740995]},"source":"service"},' +
  '"retries":{"value":3,"source":"service"}},' +
  '"flags":{"banner.enabled":{"is_active":true,"source":"service"}}}';

let clients: NexusClient[] = [];

afterEach(() => {
  for (const c of clients) c.close();
  clients = [];
});

describe('NexusOpenFeatureProvider - real React Native NexusClient & offline storage round-trip', () => {
  it('preserves 9007199254740993 across cold sync, offline storage hydration, and OpenFeature resolution', async () => {
    const data = new Map<string, string>();
    const storage: NexusStorage = {
      getItem: (k) => data.get(k) ?? null,
      setItem: (k, v) => {
        data.set(k, v);
      },
    };

    const customFetch: typeof fetch = () =>
      Promise.resolve(
        new Response(SYNC_BODY, { status: 200, headers: { 'Content-Type': 'application/json' } }),
      );

    // Cold boot -> writes to storage
    const cold = await NexusClient.create({
      baseUrl: 'https://blue-ocean-a5rx7.westyx.dev',
      apiKey: 'wxp_test_key',
      storage,
      fetch: customFetch,
    });
    clients.push(cold);
    expect(cold.hydratedFromCache).toBe(false);

    // Warm boot -> hydrates from storage with 0 network calls
    const warm = await NexusClient.create({
      baseUrl: 'https://blue-ocean-a5rx7.westyx.dev',
      apiKey: 'wxp_test_key',
      storage,
      fetch: () => Promise.reject(new Error('should not fetch on fresh cache')),
    });
    clients.push(warm);
    expect(warm.hydratedFromCache).toBe(true);

    const provider = createOpenFeatureProvider(warm);
    await provider.initialize(ctx);

    // Composite object/array with unsafe bigint -> lossless decimal strings
    const limits = provider.resolveObjectEvaluation('limits', {}, ctx, logger);
    expect(limits.reason).toBe(StandardResolutionReasons.STATIC);
    expect(limits.value).toEqual({ max: '9007199254740993', tiers: [1, '9007199254740995'] });

    // Scalar unsafe bigint -> TYPE_MISMATCH rather than silent precision loss
    const scalar = provider.resolveNumberEvaluation('big_scalar', 0, ctx, logger);
    expect(scalar.errorCode).toBe(ErrorCode.TYPE_MISMATCH);
    expect(warm.getConfig('big_scalar')).toBe(9007199254740993n);

    // Safe number & boolean flag
    expect(provider.resolveNumberEvaluation('retries', 0, ctx, logger).value).toBe(3);
    expect(provider.resolveBooleanEvaluation('banner.enabled', false, ctx, logger).value).toBe(
      true,
    );

    // Cache isolation on plain frozen object
    const theme = provider.resolveObjectEvaluation('theme', {}, ctx, logger).value as {
      dark: boolean;
      tags: string[];
    };
    expect(() => {
      theme.dark = false;
    }).toThrow(TypeError);
    expect(() => theme.tags.push('b')).toThrow(TypeError);

    await provider.onClose();
  });
});
