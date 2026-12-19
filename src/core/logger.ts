// GENERATED FILE - DO NOT EDIT.
//
// Copied from the shared sources (@westyx-nexus/sdk-internal v0.23.1), which
// are where this file is written and tested. Editing it here would create a
// second version of the client - the exact problem the shared sources
// exist to prevent - and the integrity job in this repository's pipeline would
// fail.
//
// To change it: edit src/logger.ts in the sdk/internal repository, run
// `node scripts/sync-to-sdks.mjs`, and commit the result in every target.

/**
 * Logging interface shared by the Angular, React and Vue SDKs.
 *
 * Values travel in `fields`, never interpolated into `message`. A message that
 * embeds its values produces a unique string per occurrence, which cannot be
 * grouped, counted or alerted on; a stable message plus structured fields can.
 *
 * The SDK never logs a secret value or a secret's key name at any level.
 */
export interface NexusLogger {
  debug(message: string, fields?: NexusLogFields): void;
  info(message: string, fields?: NexusLogFields): void;
  warn(message: string, fields?: NexusLogFields): void;
  error(message: string, fields?: NexusLogFields): void;
}

/** Structured values attached to a log record. `cause` carries the error. */
export interface NexusLogFields {
  readonly [key: string]: unknown;
  readonly cause?: unknown;
}

/** Used when no logger is configured. */
export const NOOP_LOGGER: NexusLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/**
 * Accepts a partially implemented logger and fills in the missing levels, so a
 * consumer can supply `{ error }` alone without the SDK having to test for each
 * method at every call site.
 */
export function normaliseLogger(logger: Partial<NexusLogger> | undefined): NexusLogger {
  if (!logger) return NOOP_LOGGER;
  return {
    debug: (message, fields) => {
      logger.debug?.(message, fields);
    },
    info: (message, fields) => {
      logger.info?.(message, fields);
    },
    warn: (message, fields) => {
      logger.warn?.(message, fields);
    },
    error: (message, fields) => {
      logger.error?.(message, fields);
    },
  };
}

/**
 * Wraps a logger so an exception thrown by the consumer's implementation cannot
 * escape into the SDK's own control flow. A logger is diagnostic equipment; a
 * broken one must not take the sync loop down with it.
 */
export function guardLogger(logger: NexusLogger): NexusLogger {
  const call =
    (fn: (m: string, f?: NexusLogFields) => void) =>
    (message: string, fields?: NexusLogFields): void => {
      try {
        fn(message, fields);
      } catch {
        // A logger that throws is ignored; there is nowhere left to report it.
      }
    };
  return {
    debug: call((m, f) => {
      logger.debug(m, f);
    }),
    info: call((m, f) => {
      logger.info(m, f);
    }),
    warn: call((m, f) => {
      logger.warn(m, f);
    }),
    error: call((m, f) => {
      logger.error(m, f);
    }),
  };
}
