import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
  test: { environment: 'node', include: ['src/__tests__/**/*.test.ts'], env: { GLOWLEAF_DISABLE_AI: '1' } },
});
