# Changelog

All notable changes to `@westyx-nexus/sdk-react-native` and `@westyx-nexus/openfeature-provider-react-native` are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-28

Shared core `@westyx-nexus/sdk-internal` `0.25.0`. Both packages share the version (`@westyx-nexus/openfeature-provider-react-native` requires `@westyx-nexus/sdk-react-native` `>=0.2.0`).

### Added
- Reactive snapshot source tracking: `NexusSnapshotSource` (`'cache' | 'network'`), `client.snapshotSource`, `client.hasLiveSync`, `useNexusSnapshotSource()`, and `useNexusHasLiveSync()`. Both transition to `'network'` / `true` on the first live `GET /v1/sync` (HTTP 200 or 304) while `hydratedFromCache` remains unchanged.
- Transport sync error observability: `NexusConnectionState` (`'online' | 'offline' | 'degraded'`), `client.lastSyncError`, `client.connectionState`, `useNexusLastSyncError()`, and `useNexusConnectionState()`, while keeping `degraded` strictly server-refusal-only so foreground resume still refreshes when offline.
- Keyless `__DEV__`-gated developer sessions via `westyx dev run` and Metro `/__westyx` proxy: optional `NexusConfig.devServerUrl` override (included in `configSignature`), automatic `NativeModules.SourceCode.scriptURL` origin discovery, and fail-closed `__DEV__` validation. Dev sessions skip offline `storage`.

### Fixed
- `sameValue()` now treats distinct `Error` instances as unequal so consecutive distinct sync errors re-render `useNexusLastSyncError()` subscribers.

## [0.1.0] - 2026-12-19

### Added
- Initial release of `@westyx-nexus/sdk-react-native` (zero runtime dependencies, React `>= 18.0.0`, React Native `>= 0.76.0` / Hermes).
- Polling-only `NexusClient` with `AppState`-aware lifecycle (`ttlMs: 300_000`, `backgroundPolling: 'minimal' | 'off'`, `backgroundTtlMs: 1_800_000`, `foregroundRefreshMinIntervalMs: 60_000`).
- Zero-dependency `NexusStorage` offline cache adapter (compatible with AsyncStorage and MMKV) with stale-while-revalidate boot, pure-JS SHA-256 storage key derivation (never persisting credentials or secrets), corruption fallback, and lossless large-integer (`bigint`) persistence.
- DOM-free `<NexusProvider>` and React hooks (`useNexus`, `useConfig`, `useFlag`, `useEvaluateAB`, `useNexusSync`, `useNexusSyncedAt`, `useNexusSyncErrors`, `useNexusKind`, `useNexusDegraded`, `useNexusBillingOverdue`, `useNexusQuarantinedUntil`, `useNexusHaltReason`, `useNexusHydratedFromCache`).
- Initial release of `@westyx-nexus/openfeature-provider-react-native` (`NexusOpenFeatureProvider`, `createOpenFeatureProvider`) bridging `@westyx-nexus/sdk-react-native` into `@openfeature/web-sdk`.
