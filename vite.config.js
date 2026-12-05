import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { resolve } from 'path';

export default defineConfig({
  plugins: [vue()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        upload: resolve(__dirname, 'index.html'),
        management: resolve(__dirname, 'index-management.html'),
      },
    },
  },
});
