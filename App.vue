<script setup>
import { ref } from 'vue';
import ImageUpload from './ImageUpload.vue';
import ImageManagement from './ImageManagement.vue';

const active = ref('upload'); // 'upload' | 'manage'
</script>

<template>
  <div class="app">
    <!-- 左侧导航 -->
    <nav class="app-nav">
      <div class="app-nav-brand">📦 OCI</div>
      <div class="app-nav-item" :class="{ active: active === 'upload' }" @click="active = 'upload'">
        镜像上传
      </div>
      <div class="app-nav-item" :class="{ active: active === 'manage' }" @click="active = 'manage'">
        镜像管理
      </div>
    </nav>

    <!-- 右侧内容 -->
    <main class="app-main">
      <ImageUpload v-if="active === 'upload'" />
      <ImageManagement v-else-if="active === 'manage'" />
    </main>
  </div>
</template>

<style scoped>
.app {
  display: flex;
  height: 100vh;
  font-family: -apple-system, "PingFang SC", "Microsoft YaHei", "Segoe UI", Arial, sans-serif;
}

/* 左侧导航 */
.app-nav {
  width: 200px;
  flex-shrink: 0;
  background: #1f2937;
  color: #fff;
  display: flex;
  flex-direction: column;
}
.app-nav-brand {
  padding: 16px 20px;
  font-size: 18px;
  font-weight: 700;
  border-bottom: 1px solid #374151;
}
.app-nav-item {
  padding: 14px 20px;
  font-size: 14px;
  cursor: pointer;
  border-bottom: 1px solid #273040;
  transition: background .15s;
}
.app-nav-item:hover {
  background: #374151;
}
.app-nav-item.active {
  background: #2d7ff9;
  color: #fff;
  font-weight: 600;
}

/* 右侧内容 */
.app-main {
  flex: 1;
  overflow: auto;
  background: #f8fafc;
  padding: 24px;
}
</style>
