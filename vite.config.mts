import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// Default `host: true` binds dual-stack so both http://127.0.0.1:5173 and
// http://[::1]:5173 are reachable. Vite's bare default of 'localhost' binds
// only [::1] on IPv6-first resolvers, breaking IPv4 callers (containers, CI).
// KOOKR_DEV_HOST overrides — e.g. '0.0.0.0' for LAN access.
const devHost: string | boolean = process.env.KOOKR_DEV_HOST ?? true;

export default defineConfig({
  plugins: [react()],
  root: 'src/frontend',
  assetsInclude: ['**/*.glb'],
  define: {
    __KOOKR_DISABLE_ONBOARDING__: JSON.stringify(process.env.KOOKR_DISABLE_ONBOARDING ?? ''),
  },
  build: {
    outDir: '../../dist/frontend',
    emptyOutDir: true,
    sourcemap: 'hidden',
    rolldownOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('/node_modules/')) return undefined;
          if (id.includes('/react/') || id.includes('/react-dom/')) return 'vendor-react';
          if (id.includes('/zustand/')) return 'vendor-state';
          if (id.includes('/@xterm/')) return 'vendor-terminal';
          // three.js is only used by the optional avatar panel. Keep it out of the shared
          // `vendor` chunk so it is downloaded only when that panel is switched on.
          if (id.includes('/three/')) return 'vendor-three';
          return 'vendor';
        },
      },
    },
  },
  server: {
    host: devHost,
    proxy: {
      '/api': 'http://127.0.0.1:4801',
      '/_kookr': 'http://127.0.0.1:4801',
      '/ws': {
        target: 'http://127.0.0.1:4801',
        ws: true,
      },
    },
  },
  test: {
    include: ['src/**/*.test.ts'],
    root: '.',
  },
});
