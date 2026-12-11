import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 개발 중 백엔드 주소. 목 서버로 테스트할 때: BACKEND=http://127.0.0.1:4399 npm run dev
const backend = (process.env.BACKEND || process.env.VITE_BACKEND || 'http://127.0.0.1:4317').replace(/\/$/, '');
const wsBackend = backend.replace(/^http/, 'ws');

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': { target: backend, changeOrigin: true },
      '/ws': { target: wsBackend, ws: true, changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
