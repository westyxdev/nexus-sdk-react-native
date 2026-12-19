// GENERATED FILE - DO NOT EDIT.
//
// Copied from the shared sources (@westyx-nexus/sdk-internal v0.23.1), which
// are where this file is written and tested. Editing it here would create a
// second version of the targeting store - the exact problem the shared sources
// exist to prevent - and the integrity job in this repository's pipeline would
// fail.
//
// To change it: edit bridge/options.ts in the sdk/internal repository, run
// `node scripts/sync-to-sdks.mjs`, and commit the result in every target.

import { DefaultLogger, type Logger } from '@openfeature/web-sdk';

/**
 * Options for the provider. Every value has a working default; pass an object
 * only to change something.
 */
export interface NexusProviderOptions {
  /**
   * Where the provider writes its diagnostics: a dropped non-string context
   * field, a failed targeted fetch, and an inactive AB Testing add-on.
   *
   * The provider fetches targeted results from `onContextChange` and
   * `initialize`, and the OpenFeature Web SDK hands a logger to the resolve
   * methods only - so the calls that have something to report are the ones with
   * no logger in scope. Pass `console`, or the logger the application already
   * uses, to see them. The default is OpenFeature's own `DefaultLogger`, which
   * writes warnings and errors to the console and discards `debug`, so the
   * diagnostics are off until asked for.
   */
  readonly logger?: Logger;

  /**
   * How long the provider stops calling `evaluate-ab` after the backend reports
   * that the AB Testing add-on is not active, in milliseconds. Default 300 000
   * (5 minutes).
   *
   * A throttle, not a latch: a project that buys the add-on starts getting
   * targeted results within this window with nothing to restart, and any success
   * clears it immediately.
   */
  readonly addonSuppressionMs?: number;
}

/** Every option with its default applied. */
export interface ResolvedOptions {
  readonly logger: Logger;
  readonly addonSuppressionMs: number;
}

/** The default add-on suppression window. */
export const DEFAULT_ADDON_SUPPRESSION_MS = 300_000;

/** The longest add-on suppression window: beyond it a timestamp sum can overflow into a permanent latch. */
export const MAX_ADDON_SUPPRESSION_MS = 86_400_000;

/**
 * Applies the defaults and rejects a value that cannot work, naming the option
 * and the value.
 *
 * Validation happens once, at construction, next to the client the provider
 * wraps - not at the first fetch, where a bad value would resurface later as
 * unexplained load with nothing pointing at the cause.
 *
 * There is deliberately no cache-lifetime option here, unlike the server
 * bridges. The targeted results are replaced when the evaluation context
 * changes and when the client reports a configuration change, both of which are
 * events rather than deadlines, so a time-to-live would have nothing to govern.
 */
export function resolveOptions(options: NexusProviderOptions = {}): ResolvedOptions {
  // Widened on purpose: plain JavaScript can pass anything, and `null` would otherwise be a raw TypeError.
  const raw: unknown = options;
  if (raw === null || typeof raw !== 'object') {
    throw new TypeError('nexus-openfeature: options must be an object');
  }
  const addonSuppressionMs = options.addonSuppressionMs ?? DEFAULT_ADDON_SUPPRESSION_MS;

  // `NaN` deserves its own check because it fails every comparison silently:
  // `NaN < 0` is false, so it would pass a range test and then make every
  // expiry comparison false, which reads as "never suppressed" rather than as a
  // bad option.
  if (!Number.isFinite(addonSuppressionMs)) {
    throw new RangeError(
      `nexus-openfeature: option "addonSuppressionMs" must be a finite number (got ${addonSuppressionMs}).`,
    );
  }
  if (addonSuppressionMs > MAX_ADDON_SUPPRESSION_MS) {
    throw new RangeError(
      `nexus-openfeature: option "addonSuppressionMs" cannot exceed ${MAX_ADDON_SUPPRESSION_MS} (got ${addonSuppressionMs}).`,
    );
  }
  if (addonSuppressionMs < 0) {
    throw new RangeError(
      `nexus-openfeature: option "addonSuppressionMs" cannot be negative (got ${addonSuppressionMs}).`,
    );
  }

  return { logger: guardLogger(options.logger ?? new DefaultLogger()), addonSuppressionMs };
}

/**
 * Wraps a logger so a consumer's implementation cannot escape into the
 * provider's control flow, and fills in a level it does not implement.
 *
 * A logger is diagnostic equipment: one that throws, or one supplied as a
 * partial object from plain JavaScript, must not take a targeted evaluation
 * down with it. The provider calls `debug` from the context-change path, which
 * runs outside any try, so an absent `debug` would surface as a `TypeError` out
 * of the OpenFeature SDK's own lifecycle.
 */
function guardLogger(logger: Logger): Logger {
  const call =
    (level: keyof Logger) =>
    (...args: unknown[]): void => {
      try {
        // Looked up per call so a logger mutated after construction is honoured,
        // and applied with the logger as the receiver, which is what the
        // unbound-method rule exists to require.
        // eslint-disable-next-line @typescript-eslint/unbound-method
        const fn: unknown = logger[level];
        if (typeof fn === 'function') {
          (fn as (...a: unknown[]) => void).apply(logger, args);
        }
      } catch {
        // Nowhere left to report it.
      }
    };
  return { error: call('error'), warn: call('warn'), info: call('info'), debug: call('debug') };
}
