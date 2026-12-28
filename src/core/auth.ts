// GENERATED FILE - DO NOT EDIT.
//
// Copied from the shared sources (@westyx-nexus/sdk-internal v0.25.0), which
// are where this file is written and tested. Editing it here would create a
// second version of the client - the exact problem the shared sources
// exist to prevent - and the integrity job in this repository's pipeline would
// fail.
//
// To change it: edit src/auth.ts in the sdk/internal repository, run
// `node scripts/sync-to-sdks.mjs`, and commit the result in every target.

import { NexusUnauthorizedError } from './errors';
import { HEADER_API_KEY, untilAborted } from './http';

/** Supplies the credential headers for one request. */
export interface AuthSource {
  /** Headers to merge into the request. */
  headers(): Promise<Record<string, string>>;
  /** Called after a 401. Returns true when a fresh credential was obtained and the request may be retried once. */
  renew(): Promise<boolean>;
  /** How the source is described in logs - never the credential itself. */
  readonly description: string;
  /** @internal Validated dev-server tunnel base URL (`${origin}/__westyx/api`) for non-browser dev sessions. */
  readonly devTunnelBaseUrl?: string | undefined;
}

/** A public API key, sent as `X-Nexus-API-Key`; a key cannot be renewed. */
export class KeyAuth implements AuthSource {
  readonly description = 'public key';
  readonly #apiKey: string;

  constructor(apiKey: string) {
    this.#apiKey = apiKey;
  }

  headers(): Promise<Record<string, string>> {
    return Promise.resolve({ [HEADER_API_KEY]: this.#apiKey });
  }

  renew(): Promise<boolean> {
    return Promise.resolve(false);
  }
}

/**
 * Runs request, and once more after a 401 when the source could renew its credential. An abort of
 * `signal` ends the wait for a renewal at once; the renewal itself is shared and keeps its deadline.
 */
export async function withRenewal<T>(
  auth: AuthSource,
  request: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await request();
  } catch (err) {
    if (err instanceof NexusUnauthorizedError && (await untilAborted(() => auth.renew(), signal))) {
      return request();
    }
    throw err;
  }
}
