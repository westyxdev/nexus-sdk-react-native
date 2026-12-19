import {
  type EvaluationContext,
  type JsonValue,
  type Logger,
  type Provider,
  type ProviderMetadata,
  type ResolutionDetails,
  OpenFeatureEventEmitter,
  ProviderEvents,
  ErrorCode,
  StandardResolutionReasons,
} from '@openfeature/web-sdk';
import type { NexusClient } from '@westyx-nexus/sdk-react-native';
import { toJsonValue } from './bridge/json-value';
import { type NexusProviderOptions, type ResolvedOptions, resolveOptions } from './bridge/options';
import { TargetingStore, readTargetingKey } from './bridge/targeting';

/**
 * OpenFeature bridge provider wrapping an existing React Native `NexusClient`.
 *
 * Feature flags (`getFlag`) are exposed as boolean evaluations with optional
 * per-user AB targeting when `targetingKey` is set. Config values (`getConfig`)
 * are exposed as string, number, and object evaluations.
 */
export class NexusOpenFeatureProvider implements Provider {
  readonly runsOn = 'client' as const;
  readonly metadata: ProviderMetadata = { name: 'Nexus React Native Provider' };
  readonly domainScoped = true;
  readonly events = new OpenFeatureEventEmitter();

  private readonly options: ResolvedOptions;
  private readonly store: TargetingStore;
  private unsubscribe: (() => void) | undefined;
  private closed = false;
  #initEpoch = 0;
  private seenRevision = -1;
  #announcedRevision = -1;
  #staleAnnounced = false;
  private context: EvaluationContext | undefined;

  constructor(
    private readonly client: NexusClient,
    options?: NexusProviderOptions,
  ) {
    this.options = resolveOptions(options);
    this.store = new TargetingStore(this.options.addonSuppressionMs);
  }

  async initialize(context?: EvaluationContext): Promise<void> {
    this.closed = false;
    const epoch = ++this.#initEpoch;
    this.context = context;

    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.store.clear();

    const startRevision = this.client.snapshotRevision;
    await this.refresh(false);
    const revision = await this.settleInitialRevision(epoch, startRevision);
    if (revision === undefined) return;

    this.seenRevision = revision;
    this.#announcedRevision = revision;
    this.#staleAnnounced = this.client.degraded;
    this.unsubscribe = this.client.subscribe(() => {
      void this.onClientChange();
    });
  }

  onContextChange(
    _oldContext: EvaluationContext,
    newContext: EvaluationContext,
  ): Promise<void> | void {
    this.context = newContext;
    if (this.closed) return;
    const fetches = this.store.needsRefresh(newContext, this.client.getFlagKeys());
    const refreshing = this.refresh(false);
    if (!fetches) {
      void refreshing;
      return;
    }
    return refreshing;
  }

  onClose(): Promise<void> {
    this.closed = true;
    this.#initEpoch += 1;
    this.seenRevision = -1;
    this.#announcedRevision = -1;
    this.#staleAnnounced = false;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.context = undefined;
    this.store.clear();
    return Promise.resolve();
  }

  resolveBooleanEvaluation(
    flagKey: string,
    defaultValue: boolean,
    ctx: EvaluationContext,
    _logger: Logger,
  ): ResolutionDetails<boolean> {
    if (!this.client.hasFlag(flagKey)) return notFound(defaultValue, flagKey);
    const snapshotValue = this.client.getFlag(flagKey, defaultValue);

    const targetingKey = readTargetingKey(ctx);
    if (targetingKey === undefined || this.store.addonSuppressed) {
      return success(snapshotValue, this.reason(StandardResolutionReasons.STATIC));
    }

    const targeted = this.store.lookup(ctx, flagKey);
    if (targeted !== undefined) {
      return success(targeted, this.reason(StandardResolutionReasons.TARGETING_MATCH));
    }

    return success(snapshotValue, StandardResolutionReasons.STALE);
  }

  resolveStringEvaluation(
    flagKey: string,
    defaultValue: string,
    _ctx: EvaluationContext,
    _logger: Logger,
  ): ResolutionDetails<string> {
    const raw = this.client.getConfig(flagKey);
    if (raw === undefined || raw === null) return notFound(defaultValue, flagKey);
    if (typeof raw !== 'string') return typeMismatch(defaultValue, flagKey, 'a string', raw);
    return success(raw, this.reason(StandardResolutionReasons.STATIC));
  }

  resolveNumberEvaluation(
    flagKey: string,
    defaultValue: number,
    _ctx: EvaluationContext,
    _logger: Logger,
  ): ResolutionDetails<number> {
    const raw = this.client.getConfig(flagKey);
    if (raw === undefined || raw === null) return notFound(defaultValue, flagKey);

    if (typeof raw === 'number') return success(raw, this.reason(StandardResolutionReasons.STATIC));

    if (typeof raw === 'bigint') {
      return bigintFitsNumber(raw)
        ? success(Number(raw), this.reason(StandardResolutionReasons.STATIC))
        : typeMismatch(defaultValue, flagKey, 'a number', raw);
    }

    return typeMismatch(defaultValue, flagKey, 'a number', raw);
  }

  resolveObjectEvaluation<T extends JsonValue>(
    flagKey: string,
    defaultValue: T,
    _ctx: EvaluationContext,
    _logger: Logger,
  ): ResolutionDetails<T> {
    const raw = this.client.getConfig(flagKey);
    if (raw === undefined || raw === null) return notFound(defaultValue, flagKey);
    if (typeof raw !== 'object') return typeMismatch(defaultValue, flagKey, 'an object', raw);
    let value: JsonValue;
    try {
      value = toJsonValue(raw);
    } catch (err) {
      if (!(err instanceof RangeError)) throw err;
      return {
        value: defaultValue,
        reason: StandardResolutionReasons.ERROR,
        errorCode: ErrorCode.PARSE_ERROR,
        errorMessage: `Config '${flagKey}' is nested too deeply`,
      };
    }
    return { value: value as T, reason: this.reason(StandardResolutionReasons.STATIC) };
  }

  private async settleInitialRevision(
    epoch: number,
    revision: number,
  ): Promise<number | undefined> {
    if (this.closed || epoch !== this.#initEpoch) return undefined;
    const current = this.client.snapshotRevision;
    if (current === revision) return revision;
    await this.refresh(true);
    return this.settleInitialRevision(epoch, current);
  }

  private async onClientChange(): Promise<void> {
    this.announceStatus();

    const revision = this.client.snapshotRevision;
    if (revision === this.seenRevision) return;
    this.seenRevision = revision;
    const epoch = this.#initEpoch;

    await this.refresh(true);

    if (
      revision !== this.seenRevision ||
      revision <= this.#announcedRevision ||
      epoch !== this.#initEpoch ||
      this.closed
    ) {
      return;
    }
    this.#announcedRevision = revision;
    this.events.emit(ProviderEvents.ConfigurationChanged);
  }

  private announceStatus(): void {
    const degraded = this.client.degraded;
    if (degraded === this.#staleAnnounced) return;
    this.#staleAnnounced = degraded;
    if (degraded) {
      this.events.emit(ProviderEvents.Stale, {
        message: `nexus-openfeature: serving cached values (${this.client.haltReason ?? 'degraded'})`,
      });
    } else {
      this.events.emit(ProviderEvents.Ready);
    }
  }

  private reason(normal: string): string {
    return this.client.degraded ? StandardResolutionReasons.STALE : normal;
  }

  private async refresh(force: boolean): Promise<void> {
    const context = this.context;
    if (this.closed || context === undefined) return;

    await this.store.refresh(
      context,
      this.client.getFlagKeys(),
      (keys, userId, attributes, signal) =>
        this.client.evaluateAB(keys, userId, attributes, signal),
      this.options.logger,
      force,
    );
  }
}

/** Creates a `NexusOpenFeatureProvider` wrapping an existing `NexusClient`. */
export function createOpenFeatureProvider(
  client: NexusClient,
  options?: NexusProviderOptions,
): NexusOpenFeatureProvider {
  return new NexusOpenFeatureProvider(client, options);
}

function success<T extends boolean | string | number>(
  value: T,
  reason: string,
): ResolutionDetails<T> {
  return { value, reason, variant: String(value) };
}

function notFound<T>(defaultValue: T, flagKey: string): ResolutionDetails<T> {
  return {
    value: defaultValue,
    reason: StandardResolutionReasons.ERROR,
    errorCode: ErrorCode.FLAG_NOT_FOUND,
    errorMessage: `Flag '${flagKey}' not found`,
  };
}

function typeMismatch<T>(
  defaultValue: T,
  flagKey: string,
  expected: string,
  actual: unknown,
): ResolutionDetails<T> {
  return {
    value: defaultValue,
    reason: StandardResolutionReasons.ERROR,
    errorCode: ErrorCode.TYPE_MISMATCH,
    errorMessage: `Config '${flagKey}' is not ${expected} (got ${describeValueType(actual)})`,
  };
}

function describeValueType(value: unknown): string {
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function bigintFitsNumber(value: bigint): boolean {
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER);
}
