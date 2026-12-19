import { describe, expect, it, vi } from 'vitest';
import {
  type NexusLogger,
  type SyncSnapshot,
  serializeSnapshot,
} from '../src/core';
import {
  type NexusStorage,
  deriveStorageKey,
  loadCachedSnapshot,
  removeCachedSnapshot,
  saveCachedSnapshot,
} from '../src/storage';

function spyLogger(): NexusLogger & { warns: string[] } {
  const warns: string[] = [];
  return {
    warns,
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((msg: string) => {
      warns.push(msg);
    }),
    error: vi.fn(),
  };
}

function makeSnapshot(): SyncSnapshot {
  return {
    keyType: 'pk',
    kind: 'frontend',
    configs: new Map<string, { value: unknown; source: string }>([
      ['big_scalar', { value: 9007199254740993n, source: 'service' }],
      [
        'nested',
        { value: { id: 9007199254740993n, items: [1, 9007199254740995n] }, source: 'service' },
      ],
    ]),
    flags: new Map([['banner', { is_active: true, source: 'service' }]]),
    errors: [],
    syncedAt: Date.now() - 1_000,
    etag: '"etag-abc"',
  };
}

describe('deriveStorageKey', () => {
  it('is deterministic, normalises host/default port/trailing slashes, differs across inputs, and never leaks apiKey', () => {
    const apiKey = 'wxp_super_secret_public_key_12345';
    const k1 = deriveStorageKey('https://svc.westyx.dev', apiKey);
    const k2 = deriveStorageKey('https://SVC.westyx.dev:443///', apiKey);
    const k3 = deriveStorageKey('https://other.westyx.dev', apiKey);
    const k4 = deriveStorageKey('https://svc.westyx.dev', 'wxp_different_key');

    expect(k1).toMatch(/^nexus:v1:[0-9a-f]{64}$/);
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
    expect(k1).not.toBe(k4);
    expect(k1).not.toContain('wxp_');
    expect(k1).not.toContain('super_secret');
    expect(k1).not.toContain('westyx.dev');
  });

  it('handles multi-byte UTF-8 and emoji in inputs without TextEncoder', () => {
    const k = deriveStorageKey('https://svc.westyx.dev/é€🚀', 'wxp_key');
    expect(k).toMatch(/^nexus:v1:[0-9a-f]{64}$/);
  });
});

describe('loadCachedSnapshot / saveCachedSnapshot', () => {
  it('round-trips losslessly with async storage (AsyncStorage-like)', async () => {
    const map = new Map<string, string>();
    const storage: NexusStorage = {
      getItem: (k) => Promise.resolve(map.get(k) ?? null),
      setItem: (k, v) => {
        map.set(k, v);
        return Promise.resolve();
      },
    };
    const logger = spyLogger();
    const key = deriveStorageKey('https://svc.westyx.dev', 'wxp_abc');
    const snap = makeSnapshot();

    await saveCachedSnapshot(storage, key, serializeSnapshot(snap), logger);
    const loaded = await loadCachedSnapshot(storage, key, logger);

    expect(logger.warns).toEqual([]);
    expect(loaded).not.toBeNull();
    expect(loaded!.configs.get('big_scalar')?.value).toBe(9007199254740993n);
    expect(loaded!.configs.get('nested')?.value).toEqual({
      id: 9007199254740993n,
      items: [1, 9007199254740995n],
    });
    expect(loaded!.flags.get('banner')?.is_active).toBe(true);
    expect(loaded!.etag).toBe('"etag-abc"');
  });

  it('round-trips losslessly with a synchronous storage adapter (e.g. wrapped MMKV)', async () => {
    const map = new Map<string, string>();
    const storage: NexusStorage = {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => {
        map.set(k, v);
      },
    };
    const logger = spyLogger();
    const key = deriveStorageKey('https://svc.westyx.dev', 'wxp_sync');

    await saveCachedSnapshot(storage, key, serializeSnapshot(makeSnapshot()), logger);
    const loaded = await loadCachedSnapshot(storage, key, logger);
    expect(loaded?.configs.get('big_scalar')?.value).toBe(9007199254740993n);
  });

  it('returns null without warning on cache miss', async () => {
    const storage: NexusStorage = {
      getItem: () => null,
      setItem: () => undefined,
    };
    const logger = spyLogger();
    expect(await loadCachedSnapshot(storage, 'missing', logger)).toBeNull();
    expect(logger.warns).toEqual([]);
  });

  it('returns null and warns on corrupted JSON, wrong schema version, or non-string entry', async () => {
    const logger = spyLogger();
    const badEntries: unknown[] = [
      '{truncated',
      JSON.stringify({ version: 99, configs: {}, flags: {}, etag: '', syncedAt: 1, keyType: 'pk', kind: '' }),
      12345,
    ];
    for (const bad of badEntries) {
      const storage: NexusStorage = {
        getItem: () => bad as string,
        setItem: () => undefined,
      };
      expect(await loadCachedSnapshot(storage, 'k', logger)).toBeNull();
    }
    expect(logger.warns).toHaveLength(3);
  });

  it('catches and logs storage I/O rejections without throwing', async () => {
    const storage: NexusStorage = {
      getItem: () => Promise.reject(new Error('disk full')),
      setItem: () => Promise.reject(new Error('read-only fs')),
      removeItem: () => Promise.reject(new Error('permission denied')),
    };
    const logger = spyLogger();

    await expect(loadCachedSnapshot(storage, 'k', logger)).resolves.toBeNull();
    await expect(saveCachedSnapshot(storage, 'k', '{}', logger)).resolves.toBeUndefined();
    await expect(removeCachedSnapshot(storage, 'k', logger)).resolves.toBeUndefined();
    expect(logger.warns).toHaveLength(3);
  });

  it('falls back to setItem(key, "") when removeItem is absent', async () => {
    const map = new Map<string, string>([['k', 'payload']]);
    const storage: NexusStorage = {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => {
        map.set(k, v);
      },
    };
    const logger = spyLogger();
    await removeCachedSnapshot(storage, 'k', logger);
    expect(map.get('k')).toBe('');
    expect(await loadCachedSnapshot(storage, 'k', logger)).toBeNull();
  });
});
