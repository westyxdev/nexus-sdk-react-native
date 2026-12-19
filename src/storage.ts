import { type NexusLogger, type SyncSnapshot, deserializeSnapshot } from './core';

/**
 * Minimal storage contract accepted by `@westyx-nexus/sdk-react-native`.
 *
 * Compatible with `@react-native-async-storage/async-storage` (async) directly,
 * and with `react-native-mmkv` (sync) via a thin `{ getItem, setItem, removeItem }` wrapper,
 * without taking a runtime dependency on either.
 */
export interface NexusStorage {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
  removeItem?(key: string): void | Promise<void>;
}

const STORAGE_KEY_PREFIX = 'nexus:v1:';

/**
 * Derives a deterministic, non-reversible storage key for `(baseUrl, apiKey)`.
 *
 * Uses a pure-JS SHA-256 digest so no `crypto.subtle` or `TextEncoder` global is
 * required on Hermes, and the raw `apiKey` never appears in storage key names.
 */
export function deriveStorageKey(baseUrl: string, apiKey: string): string {
  const normalisedBase = normaliseBaseUrl(baseUrl);
  const digest = sha256Hex(`${normalisedBase}\0${apiKey}`);
  return `${STORAGE_KEY_PREFIX}${digest}`;
}

function normaliseBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  try {
    const url = new URL(trimmed);
    const protocol = url.protocol.toLowerCase();
    const hostname = url.hostname.toLowerCase();
    const isDefaultPort =
      (protocol === 'https:' && url.port === '443') ||
      (protocol === 'http:' && url.port === '80');
    const port = url.port !== '' && !isDefaultPort ? `:${url.port}` : '';
    return `${protocol}//${hostname}${port}${stripTrailingSlashes(url.pathname)}`;
  } catch {
    return stripTrailingSlashes(trimmed);
  }
}

/**
 * Loads and validates a cached snapshot from `storage`.
 *
 * Returns `null` on cache miss, storage I/O failure, corrupt JSON, or schema mismatch
 * without throwing so the client can fall back to a clean network sync.
 */
export async function loadCachedSnapshot(
  storage: NexusStorage,
  key: string,
  logger: NexusLogger,
): Promise<SyncSnapshot | null> {
  let raw: unknown;
  try {
    raw = await storage.getItem(key);
  } catch (err) {
    logger.warn('nexus: failed to read offline cache', { cause: err });
    return null;
  }

  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'string') {
    logger.warn('nexus: ignoring malformed offline cache entry');
    return null;
  }

  const snapshot = deserializeSnapshot(raw);
  if (snapshot === null) {
    logger.warn('nexus: ignoring corrupted or incompatible offline cache entry');
    return null;
  }
  return snapshot;
}

/**
 * Persists a serialized snapshot string to `storage`.
 *
 * Storage I/O failures are logged and absorbed so cache write errors never crash
 * the application or interrupt polling.
 */
export async function saveCachedSnapshot(
  storage: NexusStorage,
  key: string,
  snapshotJson: string,
  logger: NexusLogger,
): Promise<void> {
  try {
    await storage.setItem(key, snapshotJson);
  } catch (err) {
    logger.warn('nexus: failed to write offline cache', { cause: err });
  }
}

/**
 * Removes a cached snapshot from `storage` when `removeItem` is supported.
 * Storage I/O failures are logged and absorbed.
 */
export async function removeCachedSnapshot(
  storage: NexusStorage,
  key: string,
  logger: NexusLogger,
): Promise<void> {
  try {
    if (typeof storage.removeItem === 'function') {
      await storage.removeItem(key);
    } else {
      await storage.setItem(key, '');
    }
  } catch (err) {
    logger.warn('nexus: failed to remove offline cache', { cause: err });
  }
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charAt(end - 1) === '/') end -= 1;
  return value.slice(0, end);
}

// ── Pure-JS UTF-8 + SHA-256 (FIPS 180-4) ──────────────────────────────────────

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function encodeUtf8Bytes(text: string): number[] {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const cp = text.codePointAt(i)!;
    if (cp <= 0x7f) {
      bytes.push(cp);
    } else if (cp <= 0x7ff) {
      bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp <= 0xffff) {
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
      i += 1;
    }
  }
  return bytes;
}

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

function padSha256Message(bytes: number[]): number[] {
  const bitLen = bytes.length * 8;
  const padded = [...bytes, 0x80];
  while (padded.length % 64 !== 56) padded.push(0);
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  padded.push(
    (hi >>> 24) & 0xff,
    (hi >>> 16) & 0xff,
    (hi >>> 8) & 0xff,
    hi & 0xff,
    (lo >>> 24) & 0xff,
    (lo >>> 16) & 0xff,
    (lo >>> 8) & 0xff,
    lo & 0xff,
  );
  return padded;
}

function compressBlock(state: number[], padded: number[], offset: number): void {
  const w = new Array<number>(64);
  for (let i = 0; i < 16; i += 1) {
    const j = offset + i * 4;
    w[i] =
      ((padded[j]! << 24) | (padded[j + 1]! << 16) | (padded[j + 2]! << 8) | padded[j + 3]!) >>> 0;
  }
  for (let i = 16; i < 64; i += 1) {
    const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
    const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
    w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
  }

  let [a, b, c, d, e, f, g, h] = state as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  for (let i = 0; i < 64; i += 1) {
    const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
    const ch = (e & f) ^ (~e & g);
    const t1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
    const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const t2 = (s0 + maj) >>> 0;

    h = g;
    g = f;
    f = e;
    e = (d + t1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) >>> 0;
  }

  state[0] = (state[0]! + a) >>> 0;
  state[1] = (state[1]! + b) >>> 0;
  state[2] = (state[2]! + c) >>> 0;
  state[3] = (state[3]! + d) >>> 0;
  state[4] = (state[4]! + e) >>> 0;
  state[5] = (state[5]! + f) >>> 0;
  state[6] = (state[6]! + g) >>> 0;
  state[7] = (state[7]! + h) >>> 0;
}

function sha256Hex(text: string): string {
  const padded = padSha256Message(encodeUtf8Bytes(text));
  const state = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  for (let offset = 0; offset < padded.length; offset += 64) {
    compressBlock(state, padded, offset);
  }
  return state.map((n) => (n >>> 0).toString(16).padStart(8, '0')).join('');
}
