import { defineConfig } from 'vitest/config';
import pkg from '../package.json' with { type: 'json' };

export default defineConfig({
  define: {
    __NEXUS_SDK_VERSION__: JSON.stringify(pkg.version),
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      exclude: ['src/bridge/**', 'src/index.ts', 'src/**/*.test.ts'],
      reporter: ['text', 'lcov'],
      thresholds: { statements: 80, branches: 70, functions: 85, lines: 80 },
    },
  },
});
