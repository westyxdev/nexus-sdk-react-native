// GENERATED FILE - DO NOT EDIT.
//
// Copied from the shared sources (@westyx-nexus/sdk-internal v0.25.0), which
// are where this file is written and tested. Editing it here would create a
// second version of the client - the exact problem the shared sources
// exist to prevent - and the integrity job in this repository's pipeline would
// fail.
//
// To change it: edit src/dev-session.ts in the sdk/internal repository, run
// `node scripts/sync-to-sdks.mjs`, and commit the result in every target.

import { type AuthSource } from './auth';
import { isDevOrigin, isLoopbackHost } from './config';
import { NexusClosedError, NexusConfigError, NexusDevSessionError, stripControl } from './errors';
import { ERROR_BODY_SNIPPET_BYTES, fetchAndRead, readBodyText } from './http';

/** The broker path `westyx dev run` serves through the dev server's proxy, on the page's own origin. */
export const DEV_SESSION_PATH = '/__westyx/session';

/** Same-origin API prefix served by `devbroker` when proxying over a `wxnet` tunnel. */
export const DEV_API_PATH = '/__westyx/api';

/** Renew this long before expiry, matching the backend SDKs' refresh window. */
const RENEW_BEFORE_MS = 60_000;

/** After a failed broker fetch, wait this long before asking again, so a dead broker is not hammered. */
export const RENEW_COOLDOWN_MS = 5_000;

/** Longest broker message shown in an error. */
const BROKER_MESSAGE_MAX = 200;

/** A bearer token is visible ASCII: no space, no CR/LF that could split a header. */
const TOKEN_SHAPE = /^[\x21-\x7e]+$/;

/** The broker answers with a small JSON document; anything larger is not the broker. */
const DEV_SESSION_BODY_LIMIT_BYTES = 16 * 1024;

const NOT_PROXIED =
  "/__westyx is not proxied - start the app with 'westyx dev run', and add the /__westyx proxy " +
  'entry to the dev server configuration (see the SDK docs)';

/** Host-supplied dev-session overrides for non-browser runtimes (e.g. React Native / Metro). */
export interface DevSessionOptions {
  /** Dev-server origin (e.g. `http://10.0.2.2:8081` or `http://192.168.1.42:8081`). */
  readonly origin: string;
  /** Explicit dev-mode flag from the host runtime (e.g. `__DEV__`); must be `true`. */
  readonly allowNonBrowser: boolean;
}

/** A developer session for one service, as the broker hands it out. */
export interface DevSession {
  readonly endpoint: string;
  readonly token: string;
  readonly expiresAt: number;
}

/** Fetches and validates the broker's answer, under one deadline. Relative URL unless `origin` is given. */
export async function fetchDevSession(
  timeoutMs: number,
  signal?: AbortSignal,
  fetchFn?: typeof fetch,
  origin?: string,
): Promise<DevSession> {
  let normalizedOrigin: string | undefined;
  if (origin !== undefined) {
    if (!isDevOrigin(origin)) {
      throw new NexusConfigError(
        'baseUrl',
        'dev session origin must be http(s) on loopback, 10.0.2.2, RFC1918, or .local without userinfo, path, query, or fragment',
        '(redacted)',
      );
    }
    normalizedOrigin = new URL(origin.trim()).origin;
  }
  const url = normalizedOrigin !== undefined ? `${normalizedOrigin}${DEV_SESSION_PATH}` : DEV_SESSION_PATH;
  let session: DevSession;
  try {
    session = await fetchAndRead(
      url,
      // FETCH_ISOLATION adds credentials: 'omit', cache: 'no-store' and referrerPolicy: 'no-referrer'.
      { method: 'GET', redirect: 'error' },
      timeoutMs,
      'dev-session',
      (response, readSignal) => readSession(response, readSignal, normalizedOrigin),
      signal,
      fetchFn,
    );
  } catch (err) {
    // First: a broker error body cut short by the abort reads as a broker failure otherwise.
    if (signal?.aborted === true) throw new NexusClosedError();
    if (err instanceof NexusDevSessionError) throw err;
    throw new NexusDevSessionError(`the dev server did not answer ${DEV_SESSION_PATH}`, err);
  }
  // A response read without a body stream does not race the signal, so an abort can land after it.
  if (signal?.aborted === true) throw new NexusClosedError();
  return session;
}

async function readSession(
  response: Response,
  signal: AbortSignal,
  devOrigin?: string,
): Promise<DevSession> {
  const mediaType = (response.headers.get('Content-Type') ?? '').split(';')[0]!.trim().toLowerCase();
  const isJson = mediaType === 'application/json';
  if (response.status === 404 || (response.status === 200 && !isJson)) {
    throw new NexusDevSessionError(NOT_PROXIED);
  }
  if ((response.status === 401 || response.status === 500) && isJson) {
    const message = await brokerMessage(response, signal);
    throw new NexusDevSessionError(
      response.status === 401
        ? `the Westyx developer session is not usable - ${message}`
        : `the Westyx CLI could not read its developer credentials: ${message}`,
    );
  }
  if (response.status !== 200) {
    throw new NexusDevSessionError(
      `unexpected response from the Westyx dev session broker (HTTP ${response.status})`,
    );
  }
  return parseSession(
    await readBodyText(response, 'dev-session', DEV_SESSION_BODY_LIMIT_BYTES, signal),
    devOrigin,
  );
}

async function brokerMessage(response: Response, signal: AbortSignal): Promise<string> {
  try {
    const body: unknown = JSON.parse(
      await readBodyText(response, 'dev-session', ERROR_BODY_SNIPPET_BYTES, signal),
    );
    const message = (body as { message?: unknown } | null)?.message;
    if (typeof message !== 'string') return 'no reason given';
    const clean = stripControl(message);
    return clean.length > BROKER_MESSAGE_MAX ? `${clean.slice(0, BROKER_MESSAGE_MAX)}...` : clean;
  } catch {
    return 'no reason given';
  }
}

function malformed(field: string): NexusDevSessionError {
  return new NexusDevSessionError(`malformed dev session response: ${field}`);
}

function parseSession(text: string, devOrigin?: string): DevSession {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw malformed('not JSON');
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw malformed('not an object');
  const { endpoint: rawEndpoint, token, expires_at: expiresAtRaw } = body as Record<string, unknown>;
  const endpoint = resolveSessionEndpoint(rawEndpoint, devOrigin);
  if (endpoint === null) throw malformed('endpoint');
  if (typeof token !== 'string' || !TOKEN_SHAPE.test(token)) throw malformed('token');
  const expiresAt = typeof expiresAtRaw === 'string' ? Date.parse(expiresAtRaw) : Number.NaN;
  if (Number.isNaN(expiresAt) || expiresAt <= Date.now()) throw malformed('expires_at');
  return { endpoint, token, expiresAt };
}

function resolveSessionEndpoint(value: unknown, devOrigin?: string): string | null {
  if (typeof value !== 'string') return null;
  if (value === DEV_API_PATH) {
    if (devOrigin !== undefined) {
      return isDevOrigin(devOrigin) ? `${new URL(devOrigin.trim()).origin}${DEV_API_PATH}` : null;
    }
    return resolveSameOriginApiEndpoint();
  }
  if (!isServiceEndpoint(value)) return null;
  if (devOrigin !== undefined && isDevOrigin(devOrigin)) {
    const originHost = new URL(devOrigin.trim()).hostname;
    const endpointHost = new URL(value).hostname;
    if (!isLoopbackHost(originHost) && isLoopbackHost(endpointHost)) {
      throw new NexusDevSessionError(
        'malformed dev session response: loopback endpoint is not reachable from a non-loopback dev origin',
      );
    }
  }
  return value;
}

function resolveSameOriginApiEndpoint(): string | null {
  const origin = (globalThis as { location?: { origin?: unknown } }).location?.origin;
  if (typeof origin !== 'string' || !isServiceEndpoint(origin)) return null;
  const url = new URL(origin);
  if (url.pathname !== '/' || !isLoopbackHost(url.hostname)) return null;
  return `${url.origin}${DEV_API_PATH}`;
}

/** An origin plus optional path: https, or http on loopback only; no userinfo, query or fragment. */
function isServiceEndpoint(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return false;
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && isLoopbackHost(url.hostname);
}

/** A developer session from the broker, sent as `Authorization: Bearer` and renewed before expiry. */
export class DevSessionAuth implements AuthSource {
  readonly description = 'developer session';
  readonly devTunnelBaseUrl: string | undefined;
  #session: DevSession;
  readonly #timeoutMs: number;
  readonly #fetchFn: typeof fetch | undefined;
  readonly #devOrigin: string | undefined;
  #refreshing: Promise<void> | null = null;
  /** No broker fetch before this instant, after one failed. */
  #retryAfter = 0;

  constructor(session: DevSession, timeoutMs: number, fetchFn?: typeof fetch, devOrigin?: string) {
    this.#session = session;
    this.#timeoutMs = timeoutMs;
    this.#fetchFn = fetchFn;
    if (devOrigin !== undefined) {
      if (!isDevOrigin(devOrigin)) {
        throw new NexusConfigError(
          'baseUrl',
          'dev session origin must be http(s) on loopback, 10.0.2.2, RFC1918, or .local without userinfo, path, query, or fragment',
          '(redacted)',
        );
      }
      this.#devOrigin = new URL(devOrigin.trim()).origin;
      this.devTunnelBaseUrl = `${this.#devOrigin}${DEV_API_PATH}`;
    }
  }

  /** The service endpoint the session belongs to. */
  get endpoint(): string {
    return this.#session.endpoint;
  }

  /** A broker failure is fatal only once the current token has expired; until then it keeps serving. */
  async headers(): Promise<Record<string, string>> {
    const now = Date.now();
    if (this.#session.expiresAt - now <= RENEW_BEFORE_MS && now >= this.#retryAfter) {
      try {
        await this.refresh();
      } catch (err) {
        if (Date.now() >= this.#session.expiresAt) throw err;
      }
    }
    if (Date.now() >= this.#session.expiresAt) {
      throw new NexusDevSessionError('the Westyx developer session expired and could not be renewed');
    }
    return { Authorization: `Bearer ${this.#session.token}` };
  }

  async renew(): Promise<boolean> {
    await this.refresh();
    return true;
  }

  /** Concurrent callers share one broker fetch. */
  private refresh(): Promise<void> {
    this.#refreshing ??= this.fetchNext()
      .catch((err: unknown) => {
        this.#retryAfter = Date.now() + RENEW_COOLDOWN_MS;
        throw err;
      })
      .finally(() => {
        this.#refreshing = null;
      });
    return this.#refreshing;
  }

  private async fetchNext(): Promise<void> {
    const next = await fetchDevSession(this.#timeoutMs, undefined, this.#fetchFn, this.#devOrigin);
    if (next.endpoint !== this.#session.endpoint) {
      throw new NexusDevSessionError(
        "the Westyx dev session now names a different service - restart 'westyx dev run'",
      );
    }
    this.#session = next;
  }
}
