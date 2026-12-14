import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const bridgeTarget = `http://127.0.0.1:${process.env.BRIDGE_PORT || 5178}`;
const bridgeWs = `ws://127.0.0.1:${process.env.BRIDGE_PORT || 5178}`;

export default defineConfig({
  plugins: [react()],
  server: {
    port: Number(process.env.VITE_PORT || 5179),
    strictPort: true,
    proxy: {
      '/api': { target: bridgeTarget, changeOrigin: true },
      '/eco-preview': { target: bridgeTarget, changeOrigin: true, ws: true },
      '/lsp': { target: bridgeWs, ws: true },
      '/dap': { target: bridgeWs, ws: true },
      '/exec': { target: bridgeWs, ws: true },
      '/term': { target: bridgeWs, ws: true },
      '/ai': { target: bridgeWs, ws: true },
      '/fs': { target: bridgeWs, ws: true },
    },
  },
  worker: { format: 'es' },
  build: { target: 'es2022', chunkSizeWarningLimit: 4000 },
});
