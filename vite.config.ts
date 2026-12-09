import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vite';
import { sfPwa } from '../StudioFramework/src/pwa/vite';

function apiProxyTarget() {
  const stateDirs = [
    ...(process.env.PI_STUDIO_DIR ? [process.env.PI_STUDIO_DIR] : []),
    path.resolve(process.cwd(), '..', '.studio', 'state'),
  ];
  for (const dir of stateDirs) {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, 'pids', 'web.json'), 'utf8'));
      if (rec?.pid === process.pid && rec?.backendPort) return `http://127.0.0.1:${Number(rec.backendPort)}`;
    } catch {}
  }
  return process.env.PI_API_PROXY ?? 'http://127.0.0.1:7494';
}

export default defineConfig({
  plugins: [
    vue(),
    sfPwa({
      name: 'pi-agent-studio',
      shortName: 'pi-studio',
      description: 'Web UI for the pi coding agent',
      themeColor: '#000000',
      backgroundColor: '#1e1e1e',
      iconUrl: '/favicon.svg',
    }),
  ],
  resolve: {
    alias: {
      '@sf': fileURLToPath(new URL('../StudioFramework/src', import.meta.url)),
    },
  },
  build: {
    target: 'esnext',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (/(node_modules)\/(marked|dompurify)\//.test(id)) return 'markdown';
          if (/node_modules\/(@vue|vue)\//.test(id)) return 'vendor';
          return undefined;
        },
      },
    },
  },
  server: {
    host: '0.0.0.0',
    port: 17000,
    allowedHosts: ['localhost', '.local', '.ts.net'],
    watch: {
      awaitWriteFinish: {
        stabilityThreshold: 150,
        pollInterval: 20,
      },
    },
    proxy: {
      '/api': {
        target: apiProxyTarget(),
        changeOrigin: true,
      },
    },
  },
});
