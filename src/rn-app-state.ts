/** React Native `AppStateStatus` values recognised by the SDK. */
export type AppStateStatusLike = 'active' | 'background' | 'inactive' | 'unknown' | 'extension';

/** Minimal `AppState` contract accepted by `NexusConfig.appState` and resolved from `react-native`. */
export interface AppStateLike {
  readonly currentState: AppStateStatusLike;
  addEventListener(
    type: 'change',
    listener: (state: AppStateStatusLike) => void,
  ): { remove(): void };
}

function isAppStateLike(value: unknown): value is AppStateLike {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { addEventListener?: unknown }).addEventListener === 'function'
  );
}

/**
 * Loads `AppState` from `react-native` at runtime when available (Metro / Hermes),
 * returning `null` in non-React-Native environments (unit tests, Node).
 */
export async function resolveDefaultAppState(): Promise<AppStateLike | null> {
  try {
    const mod = (await import('react-native')) as { AppState?: unknown };
    return isAppStateLike(mod.AppState) ? mod.AppState : null;
  } catch {
    return null;
  }
}

/**
 * Extracts the Metro dev-server origin from `NativeModules.SourceCode.scriptURL` when available,
 * returning `null` in non-React-Native environments or when `scriptURL` is absent/invalid.
 */
export async function resolveDefaultDevServerOrigin(): Promise<string | null> {
  try {
    const mod = (await import('react-native')) as {
      NativeModules?: {
        SourceCode?: {
          scriptURL?: unknown;
          getConstants?: () => { scriptURL?: unknown };
        };
      };
    };
    const sourceCode = mod.NativeModules?.SourceCode;
    const scriptUrl = sourceCode?.getConstants?.().scriptURL ?? sourceCode?.scriptURL;
    if (typeof scriptUrl !== 'string' || scriptUrl.trim() === '') return null;
    const url = new URL(scriptUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}
