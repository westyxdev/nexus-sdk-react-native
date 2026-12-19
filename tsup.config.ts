import { defineConfig } from 'tsup';
import pkg from './package.json' with { type: 'json' };

export default defineConfig({
  define: {
    __NEXUS_SDK_VERSION__: JSON.stringify(pkg.version),
  },
  entry: ['src/index.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: true,
  clean: true,
  treeshake: false,
  target: 'es2022',
  // React and React Native are peer dependencies resolved from the consumer's tree.
  // The shared core in src/core is compiled into this bundle (zero runtime dependencies).
  external: ['react', 'react/jsx-runtime', 'react-native'],
  outExtension({ format }) {
    return format === 'esm'
      ? { js: '.js', dts: '.d.ts' }
      : { js: '.cjs', dts: '.d.cts' };
  },
});
