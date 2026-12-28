import type { NexusConfig } from './nexus-client';

/**
 * A 64-bit digest of the API key, prefixed by its length, so the key itself never enters React state.
 */
export function fingerprint(apiKey: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (const char of apiKey) {
    const code = char.codePointAt(0)!;
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const hex = (n: number): string => (n >>> 0).toString(16).padStart(8, '0');
  return `${apiKey.length.toString(36)}:${hex(h2)}${hex(h1)}`;
}

const identities = new WeakMap<object, number>();
let nextIdentity = 0;

function objectRefId(ref: object): string {
  let id = identities.get(ref);
  if (id === undefined) {
    nextIdentity += 1;
    id = nextIdentity;
    identities.set(ref, id);
  }
  return `r${id}`;
}

function part(value: unknown): string {
  if (value === undefined) return 'u';
  if (value === null) return 'z';
  switch (typeof value) {
    case 'number':
      return Object.is(value, -0) ? 'n-0' : `n${String(value)}`;
    case 'string':
      return `s${JSON.stringify(value)}`;
    case 'boolean':
      return value ? 'bt' : 'bf';
    case 'bigint':
      return `i${value.toString()}`;
    case 'symbol':
      return `y${String(value.description)}`;
    default:
      return Array.isArray(value) ? `[${value.map(part).join(',')}]` : objectRefId(value);
  }
}

/**
 * Stable signature over the config options that require recreating the `NexusClient`.
 * `logger`, `storage`, `fetch`, and `appState` are read at client creation so inline adapters do
 * not tear down the provider tree on parent re-renders.
 */
export function configSignature(config: unknown): string {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) return 'invalid';
  try {
    const c = config as NexusConfig;
    return [
      part(c.baseUrl),
      typeof c.apiKey === 'string' ? `k${fingerprint(c.apiKey)}` : part(c.apiKey),
      part(c.devServerUrl),
      part(c.ttlMs),
      part(c.requestTimeoutMs),
      part(c.backgroundPolling),
      part(c.backgroundTtlMs),
      part(c.foregroundRefreshMinIntervalMs),
    ].join('|');
  } catch {
    return 'invalid';
  }
}
