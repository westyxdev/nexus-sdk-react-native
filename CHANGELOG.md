# Changelog

All notable changes to `@westyx-nexus/sdk-react-native` and `@westyx-nexus/openfeature-provider-react-native` are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-19

### Added
- Initial release of `@westyx-nexus/sdk-react-native` (zero runtime dependencies, React `>= 18.0.0`, React Native `>= 0.76.0` / Hermes).
- Polling-only `NexusClient` with `AppState`-aware lifecycle (`ttlMs: 300_000`, `backgroundPolling: 'minimal' | 'off'`, `backgroundTtlMs: 1_800_000`, `foregroundRefreshMinIntervalMs: 60_000`).
- Zero-dependency `NexusStorage` offline cache adapter (compatible with AsyncStorage and MMKV) with stale-while-revalidate boot, pure-JS SHA-256 storage key derivation (never persisting credentials or secrets), corruption fallback, and lossless large-integer (`bigint`) persistence.
- DOM-free `<NexusProvider>` and React hooks (`useNexus`, `useConfig`, `useFlag`, `useEvaluateAB`, `useNexusSync`, `useNexusSyncedAt`, `useNexusSyncErrors`, `useNexusKind`, `useNexusDegraded`, `useNexusBillingOverdue`, `useNexusQuarantinedUntil`, `useNexusHaltReason`, `useNexusHydratedFromCache`).
- Initial release of `@westyx-nexus/openfeature-provider-react-native` (`NexusOpenFeatureProvider`, `createOpenFeatureProvider`) bridging `@westyx-nexus/sdk-react-native` into `@openfeature/web-sdk`.
