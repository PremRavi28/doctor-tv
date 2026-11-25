import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import legacy from '@vitejs/plugin-legacy';

const OLDEST_TV_BROWSER = 'chrome >= 53';
const page = (file: string) => fileURLToPath(new URL(file, import.meta.url));

export default defineConfig({
  plugins: [
    react(),
    // Newer TVs load the modern bundle; old ones (down to Chrome 53) get the transpiled + polyfilled one.
    legacy({ targets: [OLDEST_TV_BROWSER] }),
  ],
  build: {
    outDir: '../server/wwwroot',
    emptyOutDir: true,
    cssTarget: 'chrome53',
    sourcemap: false,
    rollupOptions: {
      // The display, plus /test: a browser check to open on a real TV.
      input: { main: page('./index.html'), test: page('./test.html') },
    },
  },
  server: {
    proxy: {
      '/api': 'http://localhost:5080',
      '/health': 'http://localhost:5080',
    },
  },
});
