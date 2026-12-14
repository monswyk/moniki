import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/**
 * Vite root is the web source directory; the bundle lands in dist/web and is
 * served by Fastify in production (src/server/web-static.ts). The dev server
 * proxies everything the SPA talks to on the same origin to the API server.
 */
export default defineConfig({
  root: 'src/web',
  plugins: [react()],
  build: {
    outDir: '../../dist/web',
    emptyOutDir: true,
  },
  server: {
    proxy: {
      '/api': 'http://localhost:3000',
      '/collab': { target: 'http://localhost:3000', ws: true },
      '/mcp': 'http://localhost:3000',
      '/healthz': 'http://localhost:3000',
    },
  },
});
