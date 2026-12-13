import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5179,
    strictPort: true,
    proxy: {
      '/api': { target: 'http://127.0.0.1:5178', changeOrigin: true },
      '/eco-preview': { target: 'http://127.0.0.1:5178', changeOrigin: true },
      '/lsp': { target: 'ws://127.0.0.1:5178', ws: true },
      '/dap': { target: 'ws://127.0.0.1:5178', ws: true },
      '/exec': { target: 'ws://127.0.0.1:5178', ws: true },
      '/term': { target: 'ws://127.0.0.1:5178', ws: true },
      '/ai': { target: 'ws://127.0.0.1:5178', ws: true },
    },
  },
  worker: { format: 'es' },
  build: { target: 'es2022', chunkSizeWarningLimit: 4000 },
});
