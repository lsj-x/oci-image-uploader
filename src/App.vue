<script setup>
import { ref } from 'vue';
import ImageUpload from './components/ImageUpload.vue';
import ImageManagement from './components/ImageManagement.vue';

const active = ref('upload'); // 'upload' | 'manage'
</script>

<template>
  <div class="app">
    <!-- 左侧导航 -->
    <nav class="app-nav">
      <div class="app-nav-brand">OCI</div>
      <div class="app-nav-item" :class="{ active: active === 'upload' }" @click="active = 'upload'">
        <svg class="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
          <polyline points="17 8 12 3 7 8"/>
          <line x1="12" x2="12" y1="3" y2="15"/>
        </svg>
        镜像上传
      </div>
      <div class="app-nav-item" :class="{ active: active === 'manage' }" @click="active = 'manage'">
        <svg class="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h2a2 2 0 0 1 2 2z"/>
        </svg>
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
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 14px 20px;
  font-size: 14px;
  cursor: pointer;
  border-bottom: 1px solid #273040;
  transition: background .15s;
}
.app-nav-item svg {
  width: 18px;
  height: 18px;
  flex-shrink: 0;
}
.app-nav-item:hover {
  background: #374151;
}
.app-nav-item.active {
  background: #2d7ff9;
  color: #fff;
  font-weight: 600;
}
.app-nav-item.active svg {
  stroke: #fff;
}

/* 右侧内容 */
.app-main {
  flex: 1;
  overflow: auto;
  background: #f8fafc;
  padding: 24px;
}
</style>
