// GENERATED FILE - DO NOT EDIT.
//
// Copied from the shared sources (@westyx-nexus/sdk-internal v0.23.1), which
// are where this file is written and tested. Editing it here would create a
// second version of the client - the exact problem the shared sources
// exist to prevent - and the integrity job in this repository's pipeline would
// fail.
//
// To change it: edit src/errors.ts in the sdk/internal repository, run
// `node scripts/sync-to-sdks.mjs`, and commit the result in every target.

/**
 * Error hierarchy shared by the packages that vendor these sources.
 *
 * Every class restores its prototype explicitly so `instanceof` keeps working
 * after down-level transpilation, and every class sets `name` so an error that
 * crosses a serialisation boundary is still identifiable.
 *
 * `instanceof` is answered by a brand rather than by the prototype chain. Each
 * consuming package carries its own copy of these classes and ships it as both
 * an ES module and a CommonJS build, so one runtime can hold several class
 * objects for a single error type - and a prototype-chain test then compares
 * identities that were never meant to be shared, answering `false` for an error
 * of exactly that type. The brand is a chain of tags, so a subclass stays
 * distinguishable from its base.
 */

/**
 * The key carrying an error's chain of tags.
 *
 * Taken from the global registry so every copy of this module resolves the same
 * symbol.
 */
const BRAND = Symbol.for('westyx-nexus.error.chain');

interface Branded {
  readonly [BRAND]: readonly string[];
}

function isBranded(value: unknown): value is Branded {
  return (
    typeof value === 'object' && value !== null && Array.isArray((value as Partial<Branded>)[BRAND])
  );
}

/**
 * The tags of every class from `ctor` up to `NexusError`.
 *
 * Read from each constructor's own `errorName` rather than from `Function.name`,
 * which a bundler rewrites - and the two copies being compared are minified
 * separately, so their rewritten names need not agree.
 */
function chainOf(ctor: unknown): readonly string[] {
  const tags: string[] = [];
  for (
    let current: unknown = ctor;
    typeof current === 'function';
    current = Object.getPrototypeOf(current)
  ) {
    const own = Object.getOwnPropertyDescriptor(current, 'errorName');
    if (typeof own?.value === 'string') tags.push(own.value);
  }
  return Object.freeze(tags);
}

/** Base class for all Westyx Nexus SDK errors. */
export class NexusError extends Error {
  /** This class's tag: a literal, so it survives minification unchanged. */
  static readonly errorName: string = 'NexusError';

  /**
   * Answers `instanceof` for the whole hierarchy - `this` is the class on the
   * right of the operator.
   *
   * A class that declares no tag of its own is outside this hierarchy - a
   * consumer's own subclass - and gets the ordinary prototype-chain answer,
   * which is the only correct one for it.
   */
  static override [Symbol.hasInstance](value: unknown): boolean {
    const tag: unknown = Object.getOwnPropertyDescriptor(this, 'errorName')?.value;
    if (typeof tag !== 'string') {
      return Object.prototype.isPrototypeOf.call(this.prototype, value as object);
    }
    return isBranded(value) && value[BRAND].includes(tag);
  }

  declare readonly [BRAND]: readonly string[];

  // `Error.cause` exists in ES2022+. It is declared here for pre-ES2022 targets
  // and defined non-enumerably below so `JSON.stringify(error)` does not carry
  // the cause chain into logs.
  declare readonly cause?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'NexusError';
    // ES2022 InstallErrorCause: an own `cause` only when one was given.
    if (cause !== undefined) {
      Object.defineProperty(this, 'cause', {
        value: cause,
        writable: true,
        configurable: true,
        enumerable: false,
      });
    }
    // Non-enumerable for the same reason as `cause`, and taken from `new.target`
    // so the chain describes the class actually constructed.
    Object.defineProperty(this, BRAND, {
      value: chainOf(new.target),
      writable: false,
      configurable: true,
      enumerable: false,
    });
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Thrown when a configuration option is missing, of the wrong type, or outside
 * its permitted range. Carries the offending option name and value so the
 * mistake is identifiable from the message alone.
 */
export class NexusConfigError extends NexusError {
  static override readonly errorName = 'NexusConfigError';

  readonly option: string;
  readonly reason: string;
  readonly value?: unknown;

  constructor(option: string, reason: string, value?: unknown) {
    super(
      `nexus: invalid configuration - ${option}: ${reason}` +
        (value === undefined ? '' : ` (received ${describeValue(value)})`),
    );
    this.option = option;
    this.reason = reason;
    if (value !== undefined) this.value = value;
    this.name = 'NexusConfigError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** How deep and how wide an array is described before it is elided. */
const DESCRIBE_MAX_DEPTH = 3;
const DESCRIBE_MAX_ITEMS = 10;

/**
 * Renders a rejected option's value for the error message.
 *
 * Bounded in depth and width, and total for every input: the value comes from
 * the caller, so a self-referential array would otherwise recurse until the
 * stack overflows - turning the error that explains the mistake into a
 * `RangeError` that explains nothing.
 */
/** Longest string shown in an error message before it is cut. */
const DESCRIBE_MAX_STRING = 64;

function describeValue(value: unknown, depth = 0): string {
  const scalar = describeScalar(value);
  if (scalar !== undefined) return scalar;
  if (Array.isArray(value)) return describeArray(value as unknown[], depth);
  try {
    return Object.prototype.toString.call(value);
  } catch {
    // A proxy can make even this throw, and an error constructor must not.
    return '[object]';
  }
}

function describeScalar(value: unknown): string | undefined {
  switch (typeof value) {
    case 'string':
      return value.length > DESCRIBE_MAX_STRING
        ? `${JSON.stringify(value.slice(0, DESCRIBE_MAX_STRING))}...`
        : JSON.stringify(value);
    case 'number':
    case 'boolean':
      return String(value);
    case 'bigint':
      return `${value}n`;
    case 'symbol':
      return value.toString();
    case 'function':
      return 'function';
    case 'undefined':
      return 'undefined';
    default:
      return value === null ? 'null' : undefined;
  }
}

function describeArray(value: unknown[], depth: number): string {
  if (depth >= DESCRIBE_MAX_DEPTH) return '[...]';
  const shown = value.slice(0, DESCRIBE_MAX_ITEMS).map((entry) => describeValue(entry, depth + 1));
  if (value.length > DESCRIBE_MAX_ITEMS) shown.push(`... ${value.length - DESCRIBE_MAX_ITEMS} more`);
  return `[${shown.join(', ')}]`;
}

/**
 * Thrown when the API key is invalid or the slug/key combination fails the
 * backend's Double-Gate check (HTTP 401).
 */
export class NexusUnauthorizedError extends NexusError {
  static override readonly errorName = 'NexusUnauthorizedError';

  constructor() {
    super('nexus: unauthorized - invalid API key or endpoint mismatch');
    this.name = 'NexusUnauthorizedError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Thrown when the requested resource or subdomain does not exist (HTTP 404). */
export class NexusNotFoundError extends NexusError {
  static override readonly errorName = 'NexusNotFoundError';

  constructor() {
    super('nexus: resource not found');
    this.name = 'NexusNotFoundError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Thrown by the client factory when the initial blocking sync cannot complete.
 * The underlying failure is on `cause`.
 */
export class NexusInitError extends NexusError {
  static override readonly errorName = 'NexusInitError';

  constructor(cause?: unknown) {
    super('nexus: initial sync failed', cause);
    this.name = 'NexusInitError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Thrown when the backend returns HTTP 402 - the tenant has at least one
 * invoice overdue by more than 14 days. Reads continue to be served from the
 * last cached snapshot; background refresh slows to the billing retry interval
 * and returns to normal on the next successful sync.
 */
export class NexusBillingError extends NexusError {
  static override readonly errorName = 'NexusBillingError';

  constructor() {
    super('nexus: payment required - tenant has overdue invoices');
    this.name = 'NexusBillingError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Thrown by `evaluateAB()` when the backend returns HTTP 403 - the AB Testing
 * add-on is not active for the tenant. Standard flag reads keep working; only
 * the evaluate-ab endpoint is gated.
 */
export class NexusAbAddonNotAvailableError extends NexusError {
  static override readonly errorName = 'NexusAbAddonNotAvailableError';

  constructor() {
    super('nexus: AB Testing add-on is not active for this tenant');
    this.name = 'NexusAbAddonNotAvailableError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Thrown when an HTTP request exceeds the configured request timeout. */
export class NexusTimeoutError extends NexusError {
  static override readonly errorName = 'NexusTimeoutError';

  readonly operation: 'sync' | 'evaluate-ab' | 'stream' | 'dev-session';
  readonly timeoutMs: number;

  constructor(operation: 'sync' | 'evaluate-ab' | 'stream' | 'dev-session', timeoutMs: number) {
    super(`nexus: ${operation} request timed out after ${timeoutMs}ms`);
    this.operation = operation;
    this.timeoutMs = timeoutMs;
    this.name = 'NexusTimeoutError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Thrown when the server returns HTTP 5xx, or 429 without a quarantine body.
 * The SDK handles this internally with an exponential-backoff retry; consumers
 * normally do not see it.
 */
export class NexusServerError extends NexusError {
  static override readonly errorName = 'NexusServerError';

  readonly status: number;
  readonly bodySnippet: string;
  readonly retryAfterMs: number | null;

  constructor(status: number, bodySnippet = '', retryAfterMs: number | null = null) {
    // Control characters stripped (CWE-117): a body with CR/LF could forge log lines.
    const snippet = stripControl(bodySnippet).slice(0, 256);
    const detail = snippet === '' ? '' : `: ${snippet}`;
    super(`nexus: server error ${status}${detail}`);
    this.status = status;
    this.bodySnippet = snippet;
    this.retryAfterMs = retryAfterMs;
    this.name = 'NexusServerError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Thrown for a status with no dedicated class. `status` is the HTTP status and
 * `code` the server's `error` field, or `null` when the body carried none.
 */
export class NexusApiError extends NexusError {
  static override readonly errorName: string = 'NexusApiError';

  readonly status: number;
  readonly code: string | null;

  constructor(message: string, status: number, code: string | null) {
    super(message);
    this.status = status;
    this.code = code;
    this.name = 'NexusApiError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Thrown when the project has switched the service's environment off: HTTP 403
 * with `{"error":"environment_disabled"}`. The cache keeps serving; the refresh
 * and the stream slow down until the environment is switched on.
 */
export class NexusEnvironmentDisabledError extends NexusApiError {
  static override readonly errorName = 'NexusEnvironmentDisabledError';
  static readonly CODE = 'environment_disabled';

  constructor() {
    super(
      "nexus: the service's environment is switched off for this project",
      403,
      NexusEnvironmentDisabledError.CODE,
    );
    this.name = 'NexusEnvironmentDisabledError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Thrown when the service is under emergency lockdown: HTTP 423 with
 * `{"error":"service_locked"}`. The cache keeps serving; the stream stops
 * reconnecting until the lockdown is lifted and the client is re-synced.
 */
export class NexusServiceLockedError extends NexusApiError {
  static override readonly errorName = 'NexusServiceLockedError';
  static readonly CODE = 'service_locked';

  constructor() {
    super('nexus: the service is locked down', 423, NexusServiceLockedError.CODE);
    this.name = 'NexusServiceLockedError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Thrown when the server returns HTTP 429 with a `{"error":"quarantined"}`
 * body. The SDK suspends syncing until `expiresAt` and reconnects the stream
 * after the window closes.
 */
export class NexusQuarantinedError extends NexusError {
  static override readonly errorName = 'NexusQuarantinedError';

  readonly reason: string;
  readonly expiresAt: Date;

  constructor(reason: string, expiresAt: Date) {
    super(`nexus: service quarantined until ${expiresAt.toISOString()} (reason: ${reason})`);
    this.reason = reason;
    this.expiresAt = expiresAt;
    this.name = 'NexusQuarantinedError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Thrown when a response body exceeds the SDK's size cap. */
export class NexusResponseTooLargeError extends NexusError {
  static override readonly errorName = 'NexusResponseTooLargeError';

  readonly limitBytes: number;
  readonly operation: string;

  constructor(limitBytes: number, operation: string) {
    super(`nexus: ${operation} response exceeded the ${limitBytes}-byte limit`);
    this.limitBytes = limitBytes;
    this.operation = operation;
    this.name = 'NexusResponseTooLargeError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Thrown when a method is called on a client that has been closed. */
export class NexusClosedError extends NexusError {
  static override readonly errorName = 'NexusClosedError';

  constructor() {
    super('nexus: the client has been closed');
    this.name = 'NexusClosedError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Thrown when a client configured with neither `baseUrl` nor `apiKey` cannot obtain its developer
 * session from `/__westyx/session` - the path `westyx dev run` serves through the dev server's
 * proxy. The message says what to do; it never contains the session token.
 */
export class NexusDevSessionError extends NexusError {
  static override readonly errorName = 'NexusDevSessionError';

  constructor(message: string, cause?: unknown) {
    super(`nexus: ${message}`, cause);
    this.name = 'NexusDevSessionError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Replaces control characters with a space so text from the wire cannot forge log lines. */
export function stripControl(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    out += code < 0x20 || code === 0x7f ? ' ' : ch;
  }
  return out;
}

/** Whether text holds a C0 control character or DEL. */
export function hasControl(text: string): boolean {
  return stripControl(text) !== text;
}
