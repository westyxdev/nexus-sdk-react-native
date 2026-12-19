# @westyx-nexus/sdk-react-native

Official React Native SDK for the [Westyx Nexus](https://westyx.dev) configuration and feature-flag platform.

## Features

- **Zero runtime dependencies** - bundles the Hermes-compatible Nexus core directly; no polyfills required on React Native 0.76+ (Expo SDK 52+).
- **Offline snapshot cache & stale-while-revalidate boot** - plug in `@react-native-async-storage/async-storage` directly, wrap `react-native-mmkv` with a 3-line `{ getItem, setItem, removeItem }` adapter, or pass any custom `NexusStorage` for instant startup with zero network calls when cached data is fresh.
- **Battery-friendly polling & `AppState` lifecycle** - polling-only transport (no long-lived SSE connections on mobile) with automatic foreground/background cadence adjustment and foreground resume cooldown.
- **DOM-free React bindings** - `<NexusProvider>` and `useSyncExternalStore`-backed hooks (`useConfig`, `useFlag`, `useEvaluateAB`, status hooks).
- **Lossless large integers** - integers beyond `Number.MAX_SAFE_INTEGER` survive sync, offline cache round-trips, and OpenFeature resolution as `bigint`.
- **OpenFeature support** - companion [`@westyx-nexus/openfeature-provider-react-native`](./openfeature) package.

## Requirements

- React `>= 18.0.0`
- React Native `>= 0.76.0` (Hermes)

## Installation

```bash
npm install @westyx-nexus/sdk-react-native
```

## Quick Start

```tsx
import AsyncStorage from '@react-native-async-storage/async-storage';
import { NexusProvider, useConfig, useFlag } from '@westyx-nexus/sdk-react-native';

function HomeScreen() {
  const showBanner = useFlag('banner.enabled', false);
  const welcomeTitle = useConfig<string>('home.title') ?? 'Welcome';
  return showBanner ? <Banner title={welcomeTitle} /> : null;
}

export function App() {
  return (
    <NexusProvider
      config={{
        baseUrl: 'https://your-service.westyx.dev',
        apiKey: 'wxp_your_public_key',
        storage: AsyncStorage,
      }}
      loadingFallback={<Splash />}
    >
      <HomeScreen />
    </NexusProvider>
  );
}
```

## License

MIT
