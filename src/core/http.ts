// GENERATED FILE - DO NOT EDIT.
//
// Copied from the shared sources (@westyx-nexus/sdk-internal v0.23.1), which
// are where this file is written and tested. Editing it here would create a
// second version of the client - the exact problem the shared sources
// exist to prevent - and the integrity job in this repository's pipeline would
// fail.
//
// To change it: edit src/http.ts in the sdk/internal repository, run
// `node scripts/sync-to-sdks.mjs`, and commit the result in every target.

import {
  NexusAbAddonNotAvailableError,
  NexusApiError,
  NexusBillingError,
  NexusEnvironmentDisabledError,
  NexusNotFoundError,
  NexusQuarantinedError,
  NexusResponseTooLargeError,
  NexusServerError,
  NexusServiceLockedError,
  NexusTimeoutError,
  NexusUnauthorizedError,
} from './errors';

export const HEADER_API_KEY = 'X-Nexus-API-Key';
export const HEADER_SDK = 'X-Nexus-SDK';
export const HEADER_IF_NONE_MATCH = 'If-None-Match';
export const HEADER_ETAG = 'ETag';
export const HEADER_RETRY_AFTER = 'Retry-After';

/** Least privilege for every SDK request: no ambient cookies, no cached answers, no page URL in `Referer`. */
export const FETCH_ISOLATION = {
  credentials: 'omit',
  cache: 'no-store',
  referrerPolicy: 'no-referrer',
} as const satisfies RequestInit;

/** The backend's `featureflags.ErrAddonNotAvailable` code; only it means the AB Testing add-on is off. */
export const AB_ADDON_NOT_ACTIVE_CODE = 'ab_testing add-on not active';

/** A server code is short and plain; anything else is ignored rather than echoed into errors and logs. */
const ERROR_CODE_SHAPE = /^[a-z0-9_ .:-]{1,64}$/i;

/** Cap on any response body the SDK reads into memory. */
export const RESPONSE_BODY_LIMIT_BYTES = 8 * 1024 * 1024;
/** Cap on an error body kept for diagnostics. */
export const ERROR_BODY_SNIPPET_BYTES = 4096;

/** Every endpoint a request can be issued against, as named in timeouts and size errors. */
export type NexusOperation = 'sync' | 'evaluate-ab' | 'stream' | 'dev-session';

/** A quarantine is honoured within this window, so a far-future `expires_at` cannot freeze a client. */
export const QUARANTINE_MIN_MS = 5_000;
export const QUARANTINE_MAX_MS = 86_400_000;

/** `Retry-After` is honoured within this window. */
export const RETRY_AFTER_MIN_MS = 5_000;
export const RETRY_AFTER_MAX_MS = 300_000;

/**
 * Parses `Retry-After` in both forms RFC 9110 permits - delta-seconds and an
 * HTTP-date - and clamps the result to `[5 s, 300 s]`. Returns `null` when the
 * header is absent or unusable, so the caller can tell "the server asked for a
 * delay" from "it did not".
 *
 * The date form is accepted because the header a browser sees is not
 * necessarily the one the service emitted: a CDN or reverse proxy in front of
 * the endpoint answers 429 in its own words, and several emit a date. The clamp
 * is what contains the clock skew the date form otherwise invites - a client
 * whose clock is wrong is held to the same 5-to-300-second window as everyone
 * else.
 */
export function parseRetryAfterMs(header: string | null): number | null {
  if (header === null) return null;
  const raw = header.trim();
  if (raw === '') return null;

  const clamp = (ms: number): number =>
    Math.min(RETRY_AFTER_MAX_MS, Math.max(RETRY_AFTER_MIN_MS, ms));

  // Delta-seconds is digits only. `parseInt` would also accept "3 days" and
  // "1e3", both of which mean something else.
  if (/^\d+$/.test(raw)) {
    return clamp(Number(raw) * 1000);
  }

  // Every HTTP-date form RFC 9110 permits begins with a three-letter weekday.
  // Requiring it keeps `Date.parse` away from the strings that are not dates but
  // that it accepts anyway: it reads "-5" and "+5" as the year 2001.
  if (!/^[A-Za-z]{3},? /.test(raw)) return null;

  const at = Date.parse(raw);
  if (Number.isNaN(at)) return null;
  const delta = at - Date.now();
  // A date already in the past asks for no delay at all, which is not the same
  // as an absent header: the server did answer, so the floor applies.
  return clamp(Math.max(0, delta));
}

/**
 * Parses a 429 body for quarantine information. Returns `null` when the body is
 * not a quarantine payload.
 */
/** A truncated snippet is not valid JSON; the backend writes keys sorted, so `error` leads. */
const LEADING_ERROR_CODE = /^\s*\{\s*"error"\s*:\s*"([^"\\]{1,64})"/;

/** The string `error` field of an error body, or `null`. */
export function parseErrorCode(body: string): string | null {
  const snippet = body.slice(0, ERROR_BODY_SNIPPET_BYTES);
  try {
    const parsed: unknown = JSON.parse(snippet);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const code = (parsed as { error?: unknown }).error;
    return typeof code === 'string' && ERROR_CODE_SHAPE.test(code) ? code : null;
  } catch {
    const code = LEADING_ERROR_CODE.exec(snippet)?.[1];
    return code !== undefined && ERROR_CODE_SHAPE.test(code) ? code : null;
  }
}

/** The error for a status with no dedicated class, built from its bounded body. */
export function apiErrorFor(status: number, body: string, message: string): NexusApiError {
  const code = parseErrorCode(body);
  if (status === 403 && code === NexusEnvironmentDisabledError.CODE) {
    return new NexusEnvironmentDisabledError();
  }
  if (status === 423 && code === NexusServiceLockedError.CODE) {
    return new NexusServiceLockedError();
  }
  return new NexusApiError(message, status, code);
}

export function tryParseQuarantine(
  body: string,
  now: number = Date.now(),
): { reason: string; expiresAt: Date } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.slice(0, ERROR_BODY_SNIPPET_BYTES));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const { error, reason, expires_at: expiresRaw } = parsed as Record<string, unknown>;
  if (error !== 'quarantined' || typeof expiresRaw !== 'string') return null;
  const at = Date.parse(expiresRaw);
  if (Number.isNaN(at)) return null;
  const clamped = Math.min(now + QUARANTINE_MAX_MS, Math.max(now + QUARANTINE_MIN_MS, at));
  return { reason: typeof reason === 'string' ? reason : '', expiresAt: new Date(clamped) };
}

/**
 * UTF-8 byte length of a JS string without relying on `TextEncoder` (which Hermes may omit).
 * Surrogate pairs encode as 4 bytes; lone surrogates encode as U+FFFD (3 bytes).
 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const cp = text.codePointAt(i)!;
    if (cp <= 0x7f) {
      bytes += 1;
    } else if (cp <= 0x7ff) {
      bytes += 2;
    } else if (cp <= 0xffff) {
      bytes += 3;
    } else {
      bytes += 4;
      i += 1;
    }
  }
  return bytes;
}

/**
 * Reads a response body with a hard size cap.
 *
 * Exceeding the cap raises `NexusResponseTooLargeError` rather than handing a
 * truncated document to the parser, which would fail somewhere unrelated - or,
 * worse, parse into a plausible but incomplete snapshot.
 */
export async function readBodyText(
  response: Response,
  operation: string,
  limitBytes = RESPONSE_BODY_LIMIT_BYTES,
  signal?: AbortSignal,
): Promise<string> {
  const declared = Number(response.headers.get('Content-Length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > limitBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new NexusResponseTooLargeError(limitBytes, operation);
  }

  const body = response.body;
  if (!body) {
    // No stream to meter, so the cap is applied to the result, in UTF-8 bytes as on the wire.
    const text = await response.text();
    if (utf8ByteLength(text) > limitBytes) {
      throw new NexusResponseTooLargeError(limitBytes, operation);
    }
    return text;
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = '';

  try {
    for (;;) {
      const { done, value } = await readOrAbort(reader, signal);
      if (done) break;
      received += value.byteLength;
      if (received > limitBytes) {
        throw new NexusResponseTooLargeError(limitBytes, operation);
      }
      // Streaming decode: a multi-byte character split across two chunks is
      // reassembled rather than turned into replacement characters.
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    reader.cancel().catch(() => undefined);
  }
}

/** One read, raced against `signal` so a stalled body cannot outlive the request's deadline. */
function readOrAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal | undefined,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (!signal) return reader.read();
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortReason(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    reader.read().then(
      (result) => {
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

/** Reads the first `ERROR_BODY_SNIPPET_BYTES` of an error body, however large it is, for diagnostics. */
export async function readErrorSnippet(response: Response, signal?: AbortSignal): Promise<string> {
  const body = response.body;
  if (!body) {
    try {
      return (await response.text()).slice(0, ERROR_BODY_SNIPPET_BYTES);
    } catch {
      return '';
    }
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    while (received < ERROR_BODY_SNIPPET_BYTES) {
      const { done, value } = await readOrAbort(reader, signal);
      if (done) break;
      const room = ERROR_BODY_SNIPPET_BYTES - received;
      const kept = value.byteLength > room ? value.subarray(0, room) : value;
      chunks.push(kept);
      received += kept.byteLength;
    }
  } catch {
    // Whatever arrived before the failure is still the best description available.
  } finally {
    reader.cancel().catch(() => undefined);
  }
  let text = '';
  for (const chunk of chunks) text += decoder.decode(chunk, { stream: true });
  return text + decoder.decode();
}

/**
 * The single status-to-error mapping used by every endpoint.
 *
 * Every endpoint shares it deliberately: mapping 429 in one place and ignoring
 * it in another is how a client ends up hammering a server that has explicitly
 * asked it to stop.
 *
 * Returns normally for 200 and 304; throws for everything else.
 */
export async function throwForStatus(
  response: Response,
  operation: string,
  signal?: AbortSignal,
): Promise<void> {
  switch (response.status) {
    case 200:
    case 304:
      return;

    // These carry nothing the SDK reads; cancelling returns the pooled connection at once.
    case 401:
      await cancelBody(response);
      throw new NexusUnauthorizedError();

    case 402:
      await cancelBody(response);
      throw new NexusBillingError();

    case 403: {
      const failure = apiErrorFor(
        403,
        await readErrorSnippet(response, signal),
        `nexus: ${operation} forbidden (HTTP 403)`,
      );
      if (operation === 'evaluate-ab' && failure.code === AB_ADDON_NOT_ACTIVE_CODE) {
        throw new NexusAbAddonNotAvailableError();
      }
      throw failure;
    }

    case 404:
      await cancelBody(response);
      throw new NexusNotFoundError();

    case 423:
      throw apiErrorFor(
        423,
        await readErrorSnippet(response, signal),
        `nexus: ${operation} locked (HTTP 423)`,
      );

    case 429: {
      const body = await readErrorSnippet(response, signal);
      const quarantine = tryParseQuarantine(body);
      if (quarantine) {
        throw new NexusQuarantinedError(quarantine.reason, quarantine.expiresAt);
      }
      throw new NexusServerError(
        429,
        body,
        parseRetryAfterMs(response.headers.get(HEADER_RETRY_AFTER)),
      );
    }

    default: {
      const body = await readErrorSnippet(response, signal);
      if (response.status >= 500 && response.status < 600) {
        throw new NexusServerError(
          response.status,
          body,
          parseRetryAfterMs(response.headers.get(HEADER_RETRY_AFTER)),
        );
      }
      throw apiErrorFor(
        response.status,
        body,
        `nexus: unexpected ${operation} status ${response.status}`,
      );
    }
  }
}

/**
 * Issues a fetch with a deadline, and with the caller's abort signal honoured.
 *
 * A request without a deadline is the failure mode that wedges a client
 * permanently: a connection a middlebox has stopped answering never settles,
 * and the in-flight guard it holds is never released.
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  operation: NexusOperation,
  callerSignal?: AbortSignal,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<Response> {
  const timeoutController = new AbortController();
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, timeoutMs);

  // AbortSignal.any is not available on every supported engine; relaying the
  // caller's abort keeps cancellation working where it is not.
  const supportsAny = typeof AbortSignal.any === 'function';
  const relay = (): void => {
    timeoutController.abort();
  };
  if (callerSignal && !supportsAny) {
    if (callerSignal.aborted) relay();
    else callerSignal.addEventListener('abort', relay, { once: true });
  }

  const signal =
    callerSignal && supportsAny
      ? AbortSignal.any([callerSignal, timeoutController.signal])
      : timeoutController.signal;

  try {
    return await fetchFn(url, { ...init, ...FETCH_ISOLATION, signal });
  } catch (err) {
    if (timedOut && callerSignal?.aborted !== true) {
      throw new NexusTimeoutError(operation, timeoutMs);
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
    if (callerSignal && !supportsAny) callerSignal.removeEventListener('abort', relay);
  }
}

/**
 * Issues a request and runs `read` on the response under one deadline and one abort signal, so a
 * body that stalls after its headers times out like a connect that stalls before them.
 *
 * `fetchWithTimeout` stays for the stream, whose body is meant to stay open.
 */
/** What `fetch` rejects with for an aborted signal (avoids `DOMException` for Hermes compatibility). */
function abortError(): Error {
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

/**
 * Starts `start` unless `signal` has already aborted, then settles with its outcome or rejects with an
 * `AbortError` as soon as `signal` aborts. The started work is not cancelled: it is shared (a coalesced
 * credential renewal) and bounded by its own deadline.
 */
export function untilAborted<T>(start: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return start();
  if (signal.aborted) return Promise.reject(abortError());
  const promise = start();
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

export async function fetchAndRead<T>(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  operation: NexusOperation,
  read: (response: Response, signal: AbortSignal) => Promise<T>,
  callerSignal?: AbortSignal,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<T> {
  // An aborted caller makes no request at all, as a real fetch would not either.
  const callerAborted = (): boolean => callerSignal?.aborted === true;
  if (callerAborted()) throw abortError();
  const controller = new AbortController();
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const relay = (): void => {
    controller.abort();
  };
  callerSignal?.addEventListener('abort', relay, { once: true });

  try {
    const response = await fetchFn(url, { ...init, ...FETCH_ISOLATION, signal: controller.signal });
    return await read(response, controller.signal);
  } catch (err) {
    if (timedOut && !callerAborted()) throw new NexusTimeoutError(operation, timeoutMs);
    throw err;
  } finally {
    clearTimeout(timeoutId);
    callerSignal?.removeEventListener('abort', relay);
  }
}

async function cancelBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}
