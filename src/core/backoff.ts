// GENERATED FILE - DO NOT EDIT.
//
// Copied from the shared sources (@westyx-nexus/sdk-internal v0.23.1), which
// are where this file is written and tested. Editing it here would create a
// second version of the client - the exact problem the shared sources
// exist to prevent - and the integrity job in this repository's pipeline would
// fail.
//
// To change it: edit src/backoff.ts in the sdk/internal repository, run
// `node scripts/sync-to-sdks.mjs`, and commit the result in every target.

/**
 * Exponential backoff used by the sync retry loop and by stream reconnection.
 *
 * Schedule (attempt -> delay): 1 -> 1 s, 2 -> 2 s, 3 -> 4 s, 4 -> 8 s,
 * 5 -> 16 s, 6 and beyond -> 30 s.
 *
 * Returns 0 for attempt counts at or below zero, which means "do not retry".
 */
export function exponentialBackoffMs(attempt: number): number {
  if (!Number.isFinite(attempt) || attempt <= 0) return 0;
  return Math.min(30_000, 1000 * 2 ** (attempt - 1));
}

/**
 * Applies full jitter to a backoff delay: a random value in `[delay/2, delay]`.
 *
 * Every tab of every browser holding a client reconnects on the same schedule
 * after a shared outage, which turns recovery into a synchronised burst against
 * the server that just came back. Jitter spreads that burst out.
 */
export function jitter(delayMs: number, random: () => number = Math.random): number {
  if (!Number.isFinite(delayMs) || delayMs <= 0) return 0;
  return Math.round(delayMs / 2 + random() * (delayMs / 2));
}

/** The largest delay `setTimeout` honours; anything above overflows to an immediate ~1 ms fire. */
export const MAX_TIMER_MS = 2_147_483_647;

/** A delay safe to hand to `setTimeout`: junk and negatives become 0, the rest is capped. */
export function clampTimerMs(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.min(ms, MAX_TIMER_MS);
}
