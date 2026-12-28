// GENERATED FILE - DO NOT EDIT.
//
// Copied from the shared sources (@westyx-nexus/sdk-internal v0.25.0), which
// are where this file is written and tested. Editing it here would create a
// second version of the client - the exact problem the shared sources
// exist to prevent - and the integrity job in this repository's pipeline would
// fail.
//
// To change it: edit src/config.ts in the sdk/internal repository, run
// `node scripts/sync-to-sdks.mjs`, and commit the result in every target.

import { type AuthSource, KeyAuth } from './auth';
import { MAX_TIMER_MS } from './backoff';
import { NexusConfigError } from './errors';
import { type NexusLogger, guardLogger, normaliseLogger } from './logger';
import { NOOP_STREAM_OBSERVER, type NexusStreamObserver } from './observer';

/** Default cache lifetime when `ttlMs` is not supplied. */
export const DEFAULT_TTL_MS = 60_000;
/** Default deadline for a single sync or evaluate-ab request. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** Default deadline for establishing the stream connection. */
export const DEFAULT_STREAM_CONNECT_TIMEOUT_MS = 15_000;
/**
 * Default liveness deadline for an established stream. Every byte resets it,
 * keepalive comments included, so a healthy but quiet stream stays open while a
 * connection dropped silently by a proxy is detected instead of reading as
 * healthy forever.
 */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 90_000;
/** Default cooldown schedule, in minutes, before the stream is retried. */
export const DEFAULT_RECONNECT_COOLDOWN_MINUTES = [5, 10, 20, 40, 60];

/** Configuration accepted by every browser SDK. */
export interface NexusCoreConfig {
  /**
   * Full service endpoint URL, e.g. `https://blue-ocean-a5rx7.westyx.dev`. A
   * path prefix is preserved; a trailing slash is not significant.
   *
   * Given together with `apiKey`. With neither, the client uses the developer
   * session `westyx dev run` serves at `/__westyx/session` on the page's own origin.
   */
  baseUrl?: string;

  /**
   * Public API key (`wxp_...`). Browser SDKs accept nothing else: a secret key
   * placed in browser code is readable by anyone who opens the bundle.
   *
   * Given together with `baseUrl`; see `baseUrl` for the keyless developer session.
   */
  apiKey?: string;

  /**
   * How long the in-memory cache is served before a background refresh is
   * triggered, in milliseconds. Must be a positive finite number.
   * Defaults to 60 000.
   */
  ttlMs?: number;

  /**
   * Deadline for a single sync or evaluate-ab request, in milliseconds. Must be
   * a positive finite number. Defaults to 30 000.
   */
  requestTimeoutMs?: number;

  /**
   * Deadline for establishing the stream connection, in milliseconds.
   * Defaults to 15 000.
   */
  streamConnectTimeoutMs?: number;

  /**
   * Liveness deadline for an established stream, in milliseconds. Reset by
   * every byte received, keepalives included. Defaults to 90 000.
   */
  streamIdleTimeoutMs?: number;

  /** Optional logger. Defaults to a no-op logger. */
  logger?: Partial<NexusLogger>;

  /** Optional stream lifecycle observer. Defaults to a no-op observer. */
  streamObserver?: NexusStreamObserver;

  /**
   * Cooldown before the SDK retries the live stream after it has fallen back to
   * polling. **Unit: minutes.**
   *
   * - `undefined` (default): `[5, 10, 20, 40, 60]`
   * - a number: a fixed interval
   * - an array: a custom schedule that stays at its last value
   *
   * Each entry must be a positive finite number, and an array must not be
   * empty - an empty schedule has no delay to apply and would reconnect without
   * pausing.
   */
  sseReconnectCooldown?: number | number[];

  /** Optional `fetch` implementation used for all HTTP requests. Defaults to `globalThis.fetch`. */
  fetch?: typeof fetch;

  /** @internal Package identity (`<client-id>/<semver>`) injected by the framework wrapper. */
  sdkHeader?: string;
}

/** A public API key (`wxp_...`). */
export type PublicApiKey = string & { readonly __brand: 'PublicApiKey' };

/**
 * Narrows a string to `PublicApiKey`, throwing if it is not a public key.
 *
 * This is the same check the SDK applies to `apiKey` at construction; it is
 * exported so a call site can carry the narrowed type through its own code.
 */
/** `wxp_` and at least one key character; no whitespace, so a pasted CR/LF cannot reach a header. */
const PUBLIC_KEY = /^wxp_[A-Za-z0-9_-]+$/;

export function assertPublicKey(key: string): asserts key is PublicApiKey {
  if (typeof key !== 'string' || !PUBLIC_KEY.test(key)) {
    throw new NexusConfigError(
      'apiKey',
      'browser SDKs require a public key (wxp_...) - a secret key placed in ' +
        'browser code is readable by anyone who opens the bundle',
      redactKey(key),
    );
  }
}

/** A known short key prefix such as `wxp_`; anything longer could be part of the credential. */
const KEY_PREFIX = /^[a-z]{2,4}_/;

/** Reduces a key to its prefix so it can be named in an error without leaking; never stringifies objects. */
export function redactKey(key: unknown): string {
  if (typeof key !== 'string') return '(redacted)';
  const prefix = KEY_PREFIX.exec(key)?.[0];
  return prefix === undefined ? '(redacted)' : `${prefix}...`;
}

/** Hosts where cleartext HTTP cannot cross a network: loopback names and addresses only. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '[::1]' || host === '::1') return true;
  return /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(host) && host.split('.').every((part) => Number(part) <= 255);
}

const DEV_API_PATH_VALUE = '/__westyx/api';
const MDNS_LABEL = /^[a-z0-9-]+$/;

function isRfc1918Ipv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return false;
    const n = Number(part);
    if (n > 255) return false;
    octets.push(n);
  }
  const [a, b] = octets as [number, number, number, number];
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return a === 192 && b === 168;
}

function isMdnsLocalHost(host: string): boolean {
  if (!host.endsWith('.local') || host.length <= '.local'.length || host.startsWith('.')) {
    return false;
  }
  const labels = host.split('.');
  return labels.every(
    (label) => label.length > 0 && !label.startsWith('-') && !label.endsWith('-') && MDNS_LABEL.test(label),
  );
}

/** Hosts permitted as non-browser dev-server origins (loopback, RFC1918 IPv4 incl. emulator host, `.local` mDNS). */
export function isDevHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return isLoopbackHost(host) || isRfc1918Ipv4(host) || isMdnsLocalHost(host);
}

/** Validates a non-browser dev-server origin (`http(s)` only, no userinfo/query/fragment/path, dev host). */
export function isDevOrigin(origin: string): boolean {
  if (typeof origin !== 'string') return false;
  const trimmed = origin.trim();
  if (trimmed === '' || trimmed.includes('?') || trimmed.includes('#')) return false;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return false;
  }
  if (!url.host) return false;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username !== '' || url.password !== '') return false;
  if (url.search !== '' || url.hash !== '' || url.pathname !== '/') return false;
  return isDevHost(url.hostname);
}

/** A validated, fully resolved configuration. */
export interface ResolvedConfig {
  readonly syncUrl: string;
  readonly streamUrl: string;
  readonly evaluateAbUrl: string;
  readonly auth: AuthSource;
  readonly ttlMs: number;
  readonly requestTimeoutMs: number;
  readonly streamConnectTimeoutMs: number;
  readonly streamIdleTimeoutMs: number;
  readonly reconnectCooldownMs: readonly number[];
  readonly logger: NexusLogger;
  /**
   * Whether the consumer supplied a logger. The default is a no-op, so a
   * failure the SDK reports only through `logger` is reported nowhere; this
   * distinguishes "chose silence" from "never asked".
   */
  readonly loggerConfigured: boolean;
  readonly observer: NexusStreamObserver;
  readonly fetch?: typeof fetch;
  readonly sdkHeader?: string;
}

const SYNC_PATH = '/v1/sync';
const STREAM_PATH = '/v1/stream';
const EVALUATE_AB_PATH = '/v1/flags/evaluate-ab';
const SDK_HEADER_SHAPE = /^[a-z-]+\/\d+\.\d+\.\d+(?:-[\dA-Za-z.-]+)?$/;

function stripTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path.charAt(end - 1) === '/') end -= 1;
  return path.slice(0, end);
}

/** Whether neither `baseUrl` nor `apiKey` is set: absent, `null` or blank both count. */
export function isDevSessionConfig(config: NexusCoreConfig): boolean {
  const raw: unknown = config;
  if (raw === null || typeof raw !== 'object') return false;
  return isBlank(config.baseUrl) && isBlank(config.apiKey);
}

function isBlank(value: unknown): boolean {
  return (
    value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
  );
}

/** The request deadline, validated the way `resolveConfig` validates it. */
export function resolveRequestTimeoutMs(config: NexusCoreConfig): number {
  return requirePositiveNumber(
    'requestTimeoutMs',
    config.requestTimeoutMs,
    DEFAULT_REQUEST_TIMEOUT_MS,
  );
}

/** The longest cooldown, in minutes, whose milliseconds still fit a timer. */
const MAX_COOLDOWN_MINUTES = Math.floor(MAX_TIMER_MS / 60_000);

function requirePositiveNumber(
  option: string,
  value: unknown,
  fallback: number,
  max: number = MAX_TIMER_MS,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number') {
    throw new NexusConfigError(option, 'must be a number', value);
  }
  if (!Number.isFinite(value) || value <= 0) {
    throw new NexusConfigError(option, 'must be a positive finite number', value);
  }
  if (value > max) {
    throw new NexusConfigError(option, `must not exceed ${max}`, value);
  }
  return value;
}

function resolveCooldownMs(raw: number | number[] | undefined): number[] {
  const toMs = (minutes: number): number => minutes * 60_000;

  if (raw === undefined) return DEFAULT_RECONNECT_COOLDOWN_MINUTES.map(toMs);

  if (typeof raw === 'number') {
    return [toMs(requirePositiveNumber('sseReconnectCooldown', raw, 0, MAX_COOLDOWN_MINUTES))];
  }

  if (!Array.isArray(raw)) {
    throw new NexusConfigError(
      'sseReconnectCooldown',
      'must be a number or an array of numbers',
      raw,
    );
  }

  if (raw.length === 0) {
    throw new NexusConfigError(
      'sseReconnectCooldown',
      'must not be an empty array - an empty schedule leaves no delay to apply',
      raw,
    );
  }

  return raw.map((entry, index) => {
    if (typeof entry !== 'number') {
      throw new NexusConfigError(`sseReconnectCooldown[${index}]`, 'must be a number', entry);
    }
    return toMs(requirePositiveNumber(`sseReconnectCooldown[${index}]`, entry, 0, MAX_COOLDOWN_MINUTES));
  });
}

/** `logger`, `streamObserver` and `fetch` must match their types when given; plain JavaScript can pass anything. */
function validateHooks(config: NexusCoreConfig): void {
  const {
    logger,
    streamObserver,
    fetch: fetchFn,
  } = config as { logger?: unknown; streamObserver?: unknown; fetch?: unknown };
  if (logger !== undefined && (logger === null || typeof logger !== 'object')) {
    throw new NexusConfigError('logger', 'must be an object with debug/info/warn/error methods', logger);
  }
  if (streamObserver !== undefined && (streamObserver === null || typeof streamObserver !== 'object')) {
    throw new NexusConfigError('streamObserver', 'must be an object', streamObserver);
  }
  if (fetchFn !== undefined && typeof fetchFn !== 'function') {
    throw new NexusConfigError('fetch', 'must be a function', fetchFn);
  }
}

/** The endpoint URL, refusing anything the request would otherwise drop silently or send in cleartext. */
function parseBaseUrl(baseUrl: string, auth?: AuthSource): URL {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new NexusConfigError('baseUrl', 'must be an absolute URL', baseUrl);
  }
  if (!url.host) {
    throw new NexusConfigError('baseUrl', 'must include a host', baseUrl);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new NexusConfigError('baseUrl', 'must use http or https', url.protocol);
  }
  // Cleartext would expose the key and let anyone on the path rewrite flags and configs.
  // Non-browser dev sessions may use cleartext HTTP only for the exact validated /__westyx/api tunnel endpoint.
  const isDevTunnel =
    auth?.devTunnelBaseUrl !== undefined &&
    auth.devTunnelBaseUrl === baseUrl &&
    url.pathname === DEV_API_PATH_VALUE &&
    isDevOrigin(url.origin);
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname) && !isDevTunnel) {
    throw new NexusConfigError('baseUrl', 'must use https for a non-loopback host', url.host);
  }
  // Rejected rather than dropped: the endpoint is built from origin and path only.
  if (url.username !== '' || url.password !== '') {
    throw new NexusConfigError('baseUrl', 'must not carry a username or password', '(redacted)');
  }
  if (url.search !== '') {
    throw new NexusConfigError('baseUrl', 'must not carry a query string', '(redacted)');
  }
  if (url.hash !== '') {
    throw new NexusConfigError('baseUrl', 'must not carry a fragment', '(redacted)');
  }
  return url;
}

/**
 * Validates and resolves a configuration, once, at construction.
 *
 * Every rejection names the option, the reason and the offending value -
 * including the array index for a schedule entry. Nothing is coerced: a
 * coerced mistake resurfaces days later as unexplained load or a stalled
 * stream, with nothing pointing at the cause.
 *
 * `auth`, when given, supplies the credential instead of `apiKey`, which is then not read.
 *
 * @throws {NexusConfigError} On any missing, mistyped or out-of-range option.
 */
export function resolveConfig(config: NexusCoreConfig, auth?: AuthSource): ResolvedConfig {
  // Widened deliberately: the SDKs are consumed from plain JavaScript too, where
  // the declared parameter type guarantees nothing at runtime.
  const raw: unknown = config;
  if (raw === null || typeof raw !== 'object') {
    throw new NexusConfigError('config', 'must be an object', raw);
  }

  const { baseUrl, apiKey } = config;
  validateHooks(config);

  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') {
    throw new NexusConfigError('baseUrl', 'is required and must be a non-empty string', baseUrl);
  }
  if (auth === undefined && (typeof apiKey !== 'string' || apiKey.trim() === '')) {
    // Redacted like every other site that names the key: the rule is what makes
    // it reviewable, not a case-by-case judgement about which branch can hold a
    // real credential.
    throw new NexusConfigError(
      'apiKey',
      'is required and must be a non-empty string',
      redactKey(apiKey),
    );
  }

  const url = parseBaseUrl(baseUrl, auth);

  // The required-key check above guarantees a string whenever no auth was given.
  if (auth === undefined) assertPublicKey(apiKey!);

  // The path prefix is part of the endpoint and is preserved; only a trailing
  // slash is dropped so the joined path does not double up. Trimmed by hand
  // rather than with `/\/+$/`, whose backtracking is super-linear on a path
  // that is all slashes.
  const base = `${url.origin}${stripTrailingSlashes(url.pathname)}`;

  const logger = guardLogger(normaliseLogger(config.logger));

  let sdkHeader: string | undefined;
  if (config.sdkHeader !== undefined) {
    if (typeof config.sdkHeader !== 'string' || !SDK_HEADER_SHAPE.test(config.sdkHeader)) {
      throw new NexusConfigError('sdkHeader', 'must match <client-id>/<semver>', config.sdkHeader);
    }
    sdkHeader = config.sdkHeader;
  }

  return {
    syncUrl: base + SYNC_PATH,
    streamUrl: base + STREAM_PATH,
    evaluateAbUrl: base + EVALUATE_AB_PATH,
    auth: auth ?? new KeyAuth(apiKey!),
    ttlMs: requirePositiveNumber('ttlMs', config.ttlMs, DEFAULT_TTL_MS),
    requestTimeoutMs: resolveRequestTimeoutMs(config),
    streamConnectTimeoutMs: requirePositiveNumber(
      'streamConnectTimeoutMs',
      config.streamConnectTimeoutMs,
      DEFAULT_STREAM_CONNECT_TIMEOUT_MS,
    ),
    streamIdleTimeoutMs: requirePositiveNumber(
      'streamIdleTimeoutMs',
      config.streamIdleTimeoutMs,
      DEFAULT_STREAM_IDLE_TIMEOUT_MS,
    ),
    reconnectCooldownMs: resolveCooldownMs(config.sseReconnectCooldown),
    logger,
    loggerConfigured: config.logger !== undefined,
    observer: config.streamObserver ?? NOOP_STREAM_OBSERVER,
    ...(config.fetch !== undefined ? { fetch: config.fetch } : {}),
    ...(sdkHeader !== undefined ? { sdkHeader } : {}),
  };
}

export type { NexusLogFields } from './logger';
