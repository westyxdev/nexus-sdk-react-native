import {
  ErrorCode,
  ProviderEvents,
  StandardResolutionReasons,
  type EvaluationContext,
  type Logger,
} from '@openfeature/web-sdk';
import type { NexusClient } from '@westyx-nexus/sdk-react-native';
import { describe, expect, it, vi } from 'vitest';
import { NexusOpenFeatureProvider, createOpenFeatureProvider } from './provider';

const noopLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function makeFakeClient(opts?: {
  configs?: Record<string, unknown>;
  flags?: Record<string, boolean>;
  degraded?: boolean;
  evaluateAB?: (
    keys: string[],
    userId: string,
    attributes?: Record<string, string>,
    signal?: AbortSignal,
  ) => Promise<Record<string, boolean>>;
}) {
  const configs = new Map<string, unknown>(Object.entries(opts?.configs ?? {}));
  const flags = new Map<string, boolean>(Object.entries(opts?.flags ?? {}));
  const listeners = new Set<() => void>();
  let revision = 0;
  let degraded = opts?.degraded ?? false;

  const client = {
    get snapshotRevision() {
      return revision;
    },
    get degraded() {
      return degraded;
    },
    get haltReason() {
      return degraded ? 'service_locked' : null;
    },
    hasFlag: (k: string) => flags.has(k),
    getFlag: (k: string, def = false) => flags.get(k) ?? def,
    getFlagKeys: () => [...flags.keys()],
    getConfig: (k: string) => configs.get(k),
    evaluateAB:
      opts?.evaluateAB ??
      vi.fn(() => Promise.resolve(Object.fromEntries([...flags.entries()]))),
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    // Test helpers
    bumpRevision() {
      revision += 1;
      for (const l of [...listeners]) l();
    },
    setDegraded(next: boolean) {
      degraded = next;
      for (const l of [...listeners]) l();
    },
  };

  return client;
}

describe('NexusOpenFeatureProvider', () => {
  it('resolves boolean, string, number, bigint, and object values with proper error mapping', async () => {
    const fake = makeFakeClient({
      configs: {
        str: 'hello',
        num: 42,
        safe_big: 100n,
        unsafe_big: 9007199254740993n,
        obj: { nested: 9007199254740993n, arr: [1, 9007199254740995n] },
        nullable: null,
      },
      flags: { dark_mode: true, beta: false },
    });

    const provider = createOpenFeatureProvider(fake as unknown as NexusClient);
    expect(provider).toBeInstanceOf(NexusOpenFeatureProvider);
    expect(provider.metadata.name).toBe('Nexus React Native Provider');
    await provider.initialize({});

    // Boolean
    expect(provider.resolveBooleanEvaluation('dark_mode', false, {}, noopLogger)).toEqual({
      value: true,
      reason: StandardResolutionReasons.STATIC,
      variant: 'true',
    });
    expect(provider.resolveBooleanEvaluation('missing', false, {}, noopLogger)).toMatchObject({
      value: false,
      reason: StandardResolutionReasons.ERROR,
      errorCode: ErrorCode.FLAG_NOT_FOUND,
    });

    // String
    expect(provider.resolveStringEvaluation('str', 'def', {}, noopLogger)).toEqual({
      value: 'hello',
      reason: StandardResolutionReasons.STATIC,
      variant: 'hello',
    });
    expect(provider.resolveStringEvaluation('num', 'def', {}, noopLogger)).toMatchObject({
      value: 'def',
      errorCode: ErrorCode.TYPE_MISMATCH,
    });
    expect(provider.resolveStringEvaluation('nullable', 'def', {}, noopLogger)).toMatchObject({
      value: 'def',
      errorCode: ErrorCode.FLAG_NOT_FOUND,
    });

    // Number + bigint
    expect(provider.resolveNumberEvaluation('num', 0, {}, noopLogger).value).toBe(42);
    expect(provider.resolveNumberEvaluation('safe_big', 0, {}, noopLogger).value).toBe(100);
    expect(provider.resolveNumberEvaluation('unsafe_big', 0, {}, noopLogger)).toMatchObject({
      value: 0,
      errorCode: ErrorCode.TYPE_MISMATCH,
    });
    expect(provider.resolveNumberEvaluation('str', 0, {}, noopLogger)).toMatchObject({
      value: 0,
      errorCode: ErrorCode.TYPE_MISMATCH,
    });
    expect(provider.resolveNumberEvaluation('missing', 7, {}, noopLogger)).toMatchObject({
      value: 7,
      errorCode: ErrorCode.FLAG_NOT_FOUND,
    });

    // Object with nested unsafe bigint -> stringified losslessly by toJsonValue
    expect(provider.resolveObjectEvaluation('obj', {}, {}, noopLogger)).toEqual({
      value: { nested: '9007199254740993', arr: [1, '9007199254740995'] },
      reason: StandardResolutionReasons.STATIC,
    });
    expect(provider.resolveObjectEvaluation('str', {}, {}, noopLogger)).toMatchObject({
      errorCode: ErrorCode.TYPE_MISMATCH,
    });
    expect(provider.resolveObjectEvaluation('missing', {}, {}, noopLogger)).toMatchObject({
      errorCode: ErrorCode.FLAG_NOT_FOUND,
    });

    await provider.onClose();
  });

  it('handles per-user targeting via onContextChange and emits ConfigurationChanged / Stale / Ready', async () => {
    const evaluateAB = vi.fn((_keys: string[], userId: string) =>
      Promise.resolve({ exp: userId === 'vip' }),
    );
    const fake = makeFakeClient({
      flags: { exp: false },
      evaluateAB,
    });

    const provider = createOpenFeatureProvider(fake as unknown as NexusClient);
    const events: string[] = [];
    provider.events.addHandler(ProviderEvents.ConfigurationChanged, () => {
      events.push('changed');
    });
    provider.events.addHandler(ProviderEvents.Stale, () => {
      events.push('stale');
    });
    provider.events.addHandler(ProviderEvents.Ready, () => {
      events.push('ready');
    });

    await provider.initialize({ targetingKey: 'regular' });
    expect(
      provider.resolveBooleanEvaluation('exp', false, { targetingKey: 'regular' }, noopLogger),
    ).toEqual({
      value: false,
      reason: StandardResolutionReasons.TARGETING_MATCH,
      variant: 'false',
    });

    const ctxVip: EvaluationContext = { targetingKey: 'vip', plan: 'pro' };
    await provider.onContextChange({ targetingKey: 'regular' }, ctxVip);
    expect(provider.resolveBooleanEvaluation('exp', false, ctxVip, noopLogger)).toEqual({
      value: true,
      reason: StandardResolutionReasons.TARGETING_MATCH,
      variant: 'true',
    });

    // Re-evaluating with same context does not return a Promise
    expect(provider.onContextChange(ctxVip, { targetingKey: 'vip', plan: 'pro' })).toBeUndefined();

    // Snapshot revision change emits ConfigurationChanged
    fake.bumpRevision();
    await vi.waitFor(() => {
      expect(events).toContain('changed');
    });

    // Degraded transitions emit Stale then Ready
    fake.setDegraded(true);
    expect(events).toContain('stale');
    expect(provider.resolveBooleanEvaluation('exp', false, ctxVip, noopLogger).reason).toBe(
      StandardResolutionReasons.STALE,
    );

    fake.setDegraded(false);
    expect(events).toContain('ready');

    await provider.onClose();
  });
});
