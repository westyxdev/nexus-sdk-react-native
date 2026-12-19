// GENERATED FILE - DO NOT EDIT.
//
// Copied from the shared sources (@westyx-nexus/sdk-internal v0.23.1), which
// are where this file is written and tested. Editing it here would create a
// second version of the targeting store - the exact problem the shared sources
// exist to prevent - and the integrity job in this repository's pipeline would
// fail.
//
// To change it: edit bridge/targeting.ts in the sdk/internal repository, run
// `node scripts/sync-to-sdks.mjs`, and commit the result in every target.

import type { EvaluationContext, EvaluationContextValue, Logger } from '@openfeature/web-sdk';

/** The backend's documented cap for one `evaluate-ab` call. */
export const MAX_KEYS_PER_REQUEST = 200;
/** At most this many `evaluate-ab` chunks are in flight for one refresh. */
export const MAX_CONCURRENT_CHUNKS = 4;
/** Distinct dropped context fields reported before the store stops naming new ones. */
export const MAX_REPORTED_DROPS = 256;
/** Longest any hold may last, whatever the server or the options ask for. */
export const MAX_HOLD_MS = 86_400_000;

/** What one `evaluate-ab` round trip looks like to the store; `signal` aborts it. */
export type EvaluateFn = (
  keys: string[],
  userId: string,
  attributes: Record<string, string>,
  signal?: AbortSignal,
) => Promise<Record<string, boolean>>;

/** How a refresh ended, which is what decides whether to announce a change. */
export type RefreshOutcome =
  /** New targeted values are in place and differ from what was there before. */
  | 'changed'
  /** The fetch succeeded and produced the same answers. */
  | 'unchanged'
  /** Nothing to do: no targeting key, no flags, or the add-on is suppressed. */
  | 'skipped'
  /** The AB Testing add-on is not active; the suppression window has started. */
  | 'addon-inactive'
  /** The request failed. The previous values, if any, are kept. */
  | 'failed';

/**
 * The targeting input the provider sends: the identity, plus the context fields
 * a cohort rule can actually match on.
 */
interface TargetingInput {
  readonly targetingKey: string;
  readonly attributes: Record<string, string>;
}

/** A refresh waiting behind the running one. Its fields are replaced in place. */
interface QueuedRefresh {
  input: TargetingInput;
  flagKeys: string[];
  evaluate: EvaluateFn;
  logger: Logger;
  epoch: number;
  readonly promise: Promise<RefreshOutcome>;
}

/**
 * Holds the targeted flag values for the evaluation context currently in force.
 *
 * The Web SDK's paradigm is a static evaluation context: the context changes
 * rarely, and `resolveBooleanEvaluation` is **synchronous**, so there is no
 * point at which an evaluation could await a request. The provider therefore
 * fetches when something changes - the context, or the snapshot the client
 * holds - and every evaluation reads what that produced. One targeting key is
 * in force at a time, so this holds exactly one entry and needs no cap or
 * eviction, unlike the per-user memo in the server bridges.
 */
export class TargetingStore {
  private input: TargetingInput | undefined;
  private values: Map<string, boolean> | undefined;

  /** The refresh currently running, so concurrent triggers make one request. */
  private inFlight: Promise<RefreshOutcome> | undefined;
  private inFlightInput: TargetingInput | undefined;

  /**
   * The single follow-up waiting behind the running request. The latest trigger
   * replaces whatever is queued rather than joining a chain, because only the
   * newest question has an answer worth spending a request on: a chain turns a
   * burst of N configuration changes into N serial round trips per user, of
   * which N-1 write values that the next link immediately overwrites.
   */
  private queued: QueuedRefresh | undefined;

  /** Context fields already reported as undeliverable, so each is named once. */
  private readonly reportedDrops = new Set<string>();

  /**
   * Bumped whenever the store is cleared or a newer refresh starts, so a request
   * that settles late cannot write its answer over the current state.
   */
  private generation = 0;

  /**
   * Bumped by `clear()` only, and read by a refresh at the moment it is
   * requested rather than when it begins.
   *
   * `generation` cannot do this job on its own. A refresh runs its request in a
   * microtask, so `clear()` called immediately afterwards happens *before* that
   * request starts - and the run then bumps `generation` itself, matches its own
   * value, and writes an identity into a store that was just emptied. A closed
   * provider holding a targeting key is exactly what `clear()` exists to
   * prevent, so the clear is counted separately and voids anything already
   * requested.
   */
  private clearEpoch = 0;

  /** Instant until which `evaluate-ab` is not called; `undefined` when not suppressed. */
  private addonMissingUntil: number | undefined;

  /** Instant until which a switched-off environment is not called; `undefined` when not held. */
  private environmentDisabledUntil: number | undefined;

  /** Instant until which a locked-down service is not called; `undefined` when not held. */
  private serviceLockedUntil: number | undefined;

  /** Instant until which a quarantined service is not called; `undefined` when not held. */
  private quarantinedUntil: number | undefined;

  /** Aborts the request of the run in flight: on `clear()`, on a superseding run, on a failed chunk. */
  private runController: AbortController | undefined;

  private readonly addonSuppressionMs: number;

  constructor(addonSuppressionMs: number) {
    this.addonSuppressionMs = addonSuppressionMs;
  }

  /**
   * Whether a recent answer reported the AB Testing add-on inactive, so the
   * snapshot should be served without a request.
   */
  get addonSuppressed(): boolean {
    return this.addonMissingUntil !== undefined && Date.now() < this.addonMissingUntil;
  }

  /** Whether a recent answer said the environment is switched off, so nothing is sent. */
  get environmentHeld(): boolean {
    return this.environmentDisabledUntil !== undefined && Date.now() < this.environmentDisabledUntil;
  }

  /** Whether a recent answer said the service is locked down, so nothing is sent. */
  get serviceLockedHeld(): boolean {
    return this.serviceLockedUntil !== undefined && Date.now() < this.serviceLockedUntil;
  }

  /** Whether a recent answer quarantined the service, so nothing is sent until it lapses. */
  get quarantineHeld(): boolean {
    return this.quarantinedUntil !== undefined && Date.now() < this.quarantinedUntil;
  }

  /** Whether any hold forbids a request right now. */
  private get held(): boolean {
    return this.addonSuppressed || this.environmentHeld || this.serviceLockedHeld || this.quarantineHeld;
  }

  /** The targeting input the stored values were fetched for, if any. */
  get activeTargetingKey(): string | undefined {
    return this.input?.targetingKey;
  }

  /**
   * The targeted value for one flag under one targeting key, or `undefined` when
   * there is none.
   *
   * The targeting key is checked rather than assumed: an evaluation carries the
   * context the SDK holds, and a refresh for a newly set identity may not have
   * completed yet. Answering from the previous user's map would be a targeted
   * answer for the wrong person, which is worse than no targeted answer at all.
   */
  lookup(context: EvaluationContext | undefined, flagKey: string): boolean | undefined {
    const candidate = inputFrom(context);
    if (candidate === undefined || this.input === undefined || !sameInput(this.input, candidate)) {
      return undefined;
    }
    return this.values?.get(flagKey);
  }

  /**
   * Whether `refresh(context, flagKeys)` would issue a request. Synchronous, so a provider can
   * answer `onContextChange` without a Promise, and without OpenFeature's RECONCILING churn.
   */
  needsRefresh(context: EvaluationContext | undefined, flagKeys: readonly string[]): boolean {
    const candidate = inputFrom(context);
    if (candidate === undefined || flagKeys.length === 0 || this.held) return false;
    return (
      this.values === undefined ||
      this.input === undefined ||
      !sameInput(this.input, candidate) ||
      this.pendingOther(candidate)
    );
  }

  /** Whether a request for another context is running or queued; its answer would replace this one's. */
  private pendingOther(input: TargetingInput): boolean {
    if (this.inFlightInput !== undefined && !sameInput(this.inFlightInput, input)) return true;
    return this.queued !== undefined && !sameInput(this.queued.input, input);
  }

  /** Drops everything held, so a closed provider retains no identity. */
  clear(): void {
    this.generation += 1;
    this.clearEpoch += 1;
    this.runController?.abort();
    this.runController = undefined;
    this.input = undefined;
    this.values = undefined;
    this.inFlight = undefined;
    this.inFlightInput = undefined;
    this.queued = undefined;
    this.reportedDrops.clear();
  }

  /** Drops the stored answers without voiding requests; `true` when something was dropped. */
  private dropValues(): boolean {
    const had = this.values !== undefined;
    this.input = undefined;
    this.values = undefined;
    return had;
  }

  /**
   * Fetches the targeted values for a context, unless nothing would change.
   *
   * `force` is what a configuration change passes: the identity is the same, but
   * the set of flags or their rules may have moved, so the previous answers have
   * to be re-asked even though the input is unchanged.
   */
  refresh(
    context: EvaluationContext,
    flagKeys: string[],
    evaluate: EvaluateFn,
    logger: Logger,
    force = false,
  ): Promise<RefreshOutcome> {
    const targetingKey = readTargetingKey(context);
    if (targetingKey === undefined) {
      // No identity: nothing is targeted, and anything held for a previous one
      // must not answer for this context.
      this.clear();
      return Promise.resolve('skipped');
    }

    const input: TargetingInput = {
      targetingKey,
      attributes: attributesFrom(context, logger, this.reportedDrops),
    };

    if (
      !force &&
      this.values !== undefined &&
      this.input !== undefined &&
      sameInput(this.input, input) &&
      !this.pendingOther(input)
    ) {
      return Promise.resolve('skipped');
    }
    // Under a hold the stored answers may belong to other attributes; they must not keep answering.
    if (this.held) {
      const stale = this.input !== undefined && !sameInput(this.input, input);
      return Promise.resolve(stale && this.dropValues() ? 'changed' : 'skipped');
    }

    // The endpoint's `keys` field is required and rejects an empty array; no flags means no targeted answers.
    if (flagKeys.length === 0) return Promise.resolve(this.dropValues() ? 'changed' : 'skipped');

    const existing = this.inFlight;

    // The same question already being asked: join it rather than ask twice - but
    // not when forced, since the answer in flight may predate the change, and not
    // while another is queued, which has already superseded and aborted it.
    if (
      !force &&
      existing !== undefined &&
      this.queued === undefined &&
      this.inFlightInput !== undefined &&
      sameInput(this.inFlightInput, input)
    ) {
      return existing;
    }

    // Read now, not when the run begins: everything below can defer the request
    // by at least a microtask, and a `clear()` in that gap has to void it.
    const epoch = this.clearEpoch;

    // Nothing is running: ask straight away.
    if (existing === undefined) return this.startRun(input, flagKeys, evaluate, logger, epoch);

    // A different question, or a forced one, runs after the current request
    // rather than beside it: two overlapping requests would let the older
    // response land last. Only one waits, and it is always the newest - the
    // callers of a superseded trigger receive the newer answer, which is the
    // one the store converges on anyway.
    // The answer in flight is about to be superseded: void it first so it settles as skipped, then stop paying for it.
    this.generation += 1;
    this.runController?.abort();

    const waiting = this.queued;
    if (waiting !== undefined) {
      waiting.input = input;
      waiting.flagKeys = flagKeys;
      waiting.evaluate = evaluate;
      waiting.logger = logger;
      waiting.epoch = epoch;
      return waiting.promise;
    }

    // `run` reports rather than throws, so the recovery is only for a rejection
    // nothing here can produce.
    const slot = {
      input,
      flagKeys,
      evaluate,
      logger,
      epoch,
    } as QueuedRefresh & { promise: Promise<RefreshOutcome> };
    slot.promise = existing
      .catch((): RefreshOutcome => 'skipped')
      .then(() => {
        if (this.queued === slot) this.queued = undefined;
        return this.startRun(slot.input, slot.flagKeys, slot.evaluate, slot.logger, slot.epoch);
      });

    // Nothing may be awaited between the check above and this assignment, or a
    // second trigger could start its own request.
    this.queued = slot;
    return slot.promise;
  }

  /**
   * Issues the request and publishes it as the one in flight.
   *
   * Deferred by a microtask on purpose, and that deferral is what `clearEpoch`
   * is written against: `clear()` called in the same turn as the trigger has to
   * void the refresh before it spends a request, and it can only do that if the
   * request has not started yet.
   */
  private startRun(
    input: TargetingInput,
    flagKeys: string[],
    evaluate: EvaluateFn,
    logger: Logger,
    epoch: number,
  ): Promise<RefreshOutcome> {
    const running = Promise.resolve().then(() =>
      this.run(input, flagKeys, evaluate, logger, epoch),
    );
    this.inFlight = running;
    this.inFlightInput = input;
    void running.finally(() => {
      if (this.inFlight === running) {
        this.inFlight = undefined;
        this.inFlightInput = undefined;
      }
    });
    return running;
  }

  private async run(
    input: TargetingInput,
    flagKeys: string[],
    evaluate: EvaluateFn,
    logger: Logger,
    epoch: number,
  ): Promise<RefreshOutcome> {
    // Cleared since this refresh was asked for, so there is nothing to answer
    // for and no reason to spend a request finding out.
    if (epoch !== this.clearEpoch) return 'skipped';
    // A queued run starts after the previous answer; a hold that answer set applies to it too.
    if (this.held) return 'skipped';

    this.generation += 1;
    const generation = this.generation;
    this.runController?.abort();
    const controller = new AbortController();
    this.runController = controller;

    try {
      const fetched = await evaluateAll(flagKeys, input, evaluate, controller);
      // Cleared on success, not just left to lapse, so suppression cannot act as
      // a latch - any response proves the add-on is active, wanted or not.
      this.addonMissingUntil = undefined;
      this.environmentDisabledUntil = undefined;
      this.serviceLockedUntil = undefined;
      this.quarantinedUntil = undefined;
      if (generation !== this.generation || epoch !== this.clearEpoch) return 'skipped';
      const changed = !sameValues(this.values, fetched);
      this.input = input;
      this.values = fetched;
      return changed ? 'changed' : 'unchanged';
    } catch (err) {
      const superseded = generation !== this.generation || epoch !== this.clearEpoch;
      if (!superseded) return this.handleFetchError(err, input, logger);
      // A hold describes the service, not the request, so it applies even to an answer nobody waits for.
      if (isHoldError(err)) this.handleFetchError(err, input, logger);
      return 'skipped';
    } finally {
      if (this.runController === controller) this.runController = undefined;
    }
  }

  private handleFetchError(err: unknown, input: TargetingInput, logger: Logger): RefreshOutcome {
    if (isAddonMissing(err)) {
      this.addonMissingUntil = Date.now() + this.addonSuppressionMs;
      logger.debug(
        'nexus-openfeature: AB Testing add-on is not active; serving the synced snapshot',
        { targeting_key: input.targetingKey },
      );
      return 'addon-inactive';
    }
    if (isEnvironmentDisabled(err)) {
      // Retrying cannot succeed until the environment is switched back on.
      if (this.environmentDisabledUntil === undefined) {
        logger.warn(
          'nexus-openfeature: the environment is switched off; targeted evaluations serve the synced snapshot',
        );
      }
      this.environmentDisabledUntil = Date.now() + this.addonSuppressionMs;
      return 'failed';
    }
    const quarantineEnd = quarantineExpiry(err);
    if (quarantineEnd !== undefined) {
      this.quarantinedUntil = Math.min(quarantineEnd, Date.now() + MAX_HOLD_MS);
      logger.debug('nexus-openfeature: the service is quarantined; targeted evaluations serve the synced snapshot', {
        until: new Date(this.quarantinedUntil).toISOString(),
      });
      return 'failed';
    }
    if (isServiceLocked(err)) {
      // Retrying cannot succeed until the lockdown is lifted.
      if (this.serviceLockedUntil === undefined) {
        logger.warn(
          'nexus-openfeature: the service is locked down; targeted evaluations serve the synced snapshot',
        );
      }
      this.serviceLockedUntil = Date.now() + this.addonSuppressionMs;
      return 'failed';
    }
    // The previous values are deliberately kept. Clearing them would turn one
    // failed request into a visible flag flip for every component reading a
    // targeted flag.
    logger.debug('nexus-openfeature: targeted evaluation failed; serving the synced snapshot', {
      targeting_key: input.targetingKey,
      error: err,
    });
    return 'failed';
  }
}

/**
 * Reads the identity out of an evaluation context, treating an empty string as
 * absent - a consumer that passes no identity must be unaffected by targeting.
 */
export function readTargetingKey(context: EvaluationContext | undefined): string | undefined {
  const key = context?.targetingKey;
  if (typeof key !== 'string' || key === '') return undefined;
  return key;
}

/**
 * Extracts the attribute map the backend can actually match on.
 *
 * `targetingKey` is a distinguished field carried separately as the user id, not
 * an attribute, so forwarding it as one as well would let a cohort rule be
 * written against an attribute the SDK only sends by accident.
 *
 * A non-string field is dropped rather than stringified: the cohort matcher
 * compares strings with `eq` / `neq` / `in`, so a coerced value would match
 * nothing, and a value that matches nothing is harder to diagnose than an
 * absent one.
 *
 * The drop is reported at `warn`, because the symptom - a cohort rule that
 * never matches for anyone - points at the rule rather than at the field, and
 * `debug` is discarded by the default logger. `reported` keeps each field name
 * to one message however often the context is re-read.
 */
export function attributesFrom(
  context: EvaluationContext,
  logger: Logger,
  reported = new Set<string>(),
): Record<string, string> {
  // Null-prototype, so a field named `__proto__` is stored as an ordinary entry.
  // On a plain object literal that assignment reaches the prototype setter, and
  // a string attribute would disappear without reaching the request or the
  // diagnostic below.
  const attributes = Object.create(null) as Record<string, string>;
  for (const [key, value] of Object.entries(context)) {
    if (key === 'targetingKey') continue;
    if (typeof value === 'string') {
      attributes[key] = value;
      continue;
    }
    if (reported.has(key) || reported.size >= MAX_REPORTED_DROPS) continue;
    reported.add(key);
    logger.warn(
      'nexus-openfeature: dropping non-string evaluation-context field; the backend matches ' +
        'cohort rules on string values only',
      { field: key, type: describeType(value) },
    );
  }
  return attributes;
}

/** Names the type of a dropped context field usefully, including `null` and arrays. */
function describeType(value: EvaluationContextValue): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (value instanceof Date) return 'Date';
  return typeof value;
}

/**
 * Whether two targeting inputs would produce the same answer.
 *
 * The attributes are part of the comparison, not only the targeting key: a
 * cohort rule matches on them, so a context that keeps one identity and moves it
 * from `plan: free` to `plan: pro` is a different question with a different
 * answer. Comparing the targeting key alone would keep reporting the previous
 * plan's values as `TARGETING_MATCH`.
 */
function sameInput(a: TargetingInput, b: TargetingInput): boolean {
  if (a.targetingKey !== b.targetingKey) return false;
  const aKeys = Object.keys(a.attributes);
  const bKeys = Object.keys(b.attributes);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) => a.attributes[key] === b.attributes[key]);
}

/** Whether a refresh produced anything a consumer could observe. */
function sameValues(
  previous: Map<string, boolean> | undefined,
  next: Map<string, boolean>,
): boolean {
  if (previous === undefined) return false;
  if (previous.size !== next.size) return false;
  for (const [key, value] of next) {
    if (previous.get(key) !== value) return false;
  }
  return true;
}

/**
 * Reports whether an `evaluate-ab` failure is the add-on gate rather than a
 * transport or server failure. The two get different treatment: an absent add-on
 * means the snapshot is authoritative, a transport failure means it is merely
 * the best available answer.
 *
 * Matched on `name` rather than with `instanceof`, because this file imports no
 * error class: the store is handed an `evaluate-ab` function and never learns
 * which client raised the failure. Every error in the SDK's hierarchy sets
 * `name` explicitly, so the tag is available without the coupling.
 */
function isAddonMissing(err: unknown): boolean {
  return err instanceof Error && err.name === 'NexusAbAddonNotAvailableError';
}

function isEnvironmentDisabled(err: unknown): boolean {
  return err instanceof Error && err.name === 'NexusEnvironmentDisabledError';
}

/** Whether the failure is one of the gates that hold every later request. */
function isHoldError(err: unknown): boolean {
  return isAddonMissing(err) || isEnvironmentDisabled(err) || isServiceLocked(err) || quarantineExpiry(err) !== undefined;
}

function isServiceLocked(err: unknown): boolean {
  return err instanceof Error && err.name === 'NexusServiceLockedError';
}

/** The targeting input a context describes, or `undefined` without an identity. Never logs. */
function inputFrom(context: EvaluationContext | undefined): TargetingInput | undefined {
  const targetingKey = readTargetingKey(context);
  if (context === undefined || targetingKey === undefined) return undefined;
  return { targetingKey, attributes: attributesFrom(context, SILENT_LOGGER, new Set()) };
}

const noop = (): void => undefined;
const SILENT_LOGGER: Logger = { error: noop, warn: noop, info: noop, debug: noop };

/** The `expiresAt` of a `NexusQuarantinedError`, matched by name like the other gates. */
function quarantineExpiry(err: unknown): number | undefined {
  if (!(err instanceof Error) || err.name !== 'NexusQuarantinedError') return undefined;
  const expiresAt = (err as { expiresAt?: unknown }).expiresAt;
  return expiresAt instanceof Date && !Number.isNaN(expiresAt.getTime()) ? expiresAt.getTime() : undefined;
}

/**
 * Evaluates every key for one identity, splitting at the backend's per-call cap.
 *
 * A failure in any chunk fails the whole refresh and aborts its siblings. Merging a successful chunk
 * with a missing one would leave some flags targeted and others not while every evaluation reported
 * `TARGETING_MATCH`. Only boolean answers are kept.
 */
async function evaluateAll(
  flagKeys: string[],
  input: TargetingInput,
  evaluate: EvaluateFn,
  controller: AbortController,
): Promise<Map<string, boolean>> {
  const chunks: string[][] = [];
  for (let start = 0; start < flagKeys.length; start += MAX_KEYS_PER_REQUEST) {
    chunks.push(flagKeys.slice(start, start + MAX_KEYS_PER_REQUEST));
  }
  const merged = new Map<string, boolean>();
  let next = 0;
  // Each worker takes the next chunk when its previous one settles, so at most MAX_CONCURRENT_CHUNKS run.
  const worker = async (): Promise<void> => {
    if (next >= chunks.length || controller.signal.aborted) return;
    const chunk = chunks[next]!;
    next += 1;
    const results = await evaluate(chunk, input.targetingKey, input.attributes, controller.signal);
    for (const [key, value] of Object.entries(results)) {
      if (typeof value === 'boolean') merged.set(key, value);
    }
    return worker();
  };
  try {
    await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_CHUNKS, chunks.length) }, worker));
  } catch (err) {
    controller.abort();
    throw err;
  }
  if (controller.signal.aborted) throw new Error('nexus-openfeature: targeted refresh aborted');
  return merged;
}
