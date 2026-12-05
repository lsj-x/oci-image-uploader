import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { resolve } from 'path';

export default defineConfig({
  // 源码根目录是 src/，构建产物输出到仓库根目录的 dist/，
  // 这样 index.html / index-management.html 位于 dist 根，符合 nginx 的 root 配置。
  root: 'src',
  plugins: [vue()],
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        upload: resolve(__dirname, 'src/index.html'),
        management: resolve(__dirname, 'src/index-management.html'),
      },
    },
  },
});
