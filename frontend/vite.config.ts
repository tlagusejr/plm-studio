import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8080',
        changeOrigin: true,
      },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./tests/setup.ts'],
    testTimeout: 20000,
    // bom-view는 전용 테스트를 자기 디렉터리 안에 둔다(docs/pdm/ui-contract.md).
    include: ['tests/**/*.test.{ts,tsx}', 'src/features/pdm/bom-view/**/*.test.{ts,tsx}'],
    css: false,
  },
});
