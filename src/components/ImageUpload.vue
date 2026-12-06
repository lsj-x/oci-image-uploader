<template>
  <div class="iu">
    <div class="iu-card">
      <!-- 头部 -->
      <div class="iu-head">
        <div class="iu-title">
          <svg class="iu-title-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="24" height="24">
  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
  <polyline points="17 8 12 3 7 8"/>
  <line x1="12" x2="12" y1="3" y2="15"/>
</svg>
          <div>
            <div class="iu-title-txt">镜像上传</div>
            <div class="iu-title-sub">浏览器直接传 OCI · 流式压缩 · 多核并行</div>
          </div>
        </div>
      </div>

      <!-- 基本信息区 -->
      <div class="iu-body">
        <div class="iu-field">
          <label class="iu-label">镜像文件（docker-archive / OCI .tar）</label>
          <div class="iu-file">
            <input ref="fileInput" type="file" accept=".tar,.tar.gz,.tgz" :disabled="uploading" @change="onFileChange" style="display:none" />
            <div
              class="iu-file-box"
              :class="{ 'has-file': file }"
              @click="!uploading && fileInput.click()"
            >
              <template v-if="file">
                <div class="iu-file-ic">📦</div>
                <div class="iu-file-name">{{ file.name }}</div>
                <div class="iu-file-size">{{ formatBytes(file.size) }} · 重新选择</div>
              </template>
              <template v-else>
                <div class="iu-file-ic">⬆️</div>
                <div class="iu-file-name">点击选择 .tar 文件</div>
                <div class="iu-file-size">docker save · nerdctl save · ctr export</div>
              </template>
            </div>
          </div>
        </div>

        <!-- 预览卡片：选好文件就显示，层数未知（如超大 .tar.gz）也照常显示 -->
        <div v-if="preview.totalBytes > 0" class="iu-preview">
          <div class="iu-preview-row">
            <span>📦 层数</span>
            <b v-if="preview.layerCount > 0">{{ preview.layerCount }}</b>
            <b v-else class="iu-muted">未知</b>
            <span class="iu-chip" :class="previewChipClass">
              {{ previewChipText }}
            </span>
            <span v-if="preview.format !== 'unknown'" class="iu-chip chip-info">{{ preview.format }}</span>
          </div>
          <div v-if="preview.layerCount > 0" class="iu-preview-row">
            <span>⏱ 预估</span><b>{{ estimateText }}</b>
            <span class="iu-muted">核 {{ compressWorkers }} · 并行 {{ uploadConcurrency }}</span>
          </div>
          <div v-if="preview.isGzip && preview.layerCount === 0" class="iu-preview-note">
            外层是 gzip 压缩，不整包解压无法统计层数；上传时会先解压再处理，耗时更长
          </div>
          <div v-else-if="preview.layerCount > 0" class="iu-preview-note">改核数/并行度会更新预估；上传后显示实际速率与剩余</div>
        </div>
        <div v-else-if="preview.probing" class="iu-preview iu-preview-pending">解析文件头部…</div>

        <div class="iu-row3">
          <div class="iu-field">
            <label class="iu-label">项目名</label>
            <input v-model.trim="project" type="text" placeholder="my-project" :disabled="uploading" class="iu-input" />
          </div>
          <div class="iu-field">
            <label class="iu-label">镜像名</label>
            <input v-model.trim="image" type="text" placeholder="my-image" :disabled="uploading" class="iu-input" />
          </div>
          <div class="iu-field iu-field-tag">
            <label class="iu-label">Tag</label>
            <input v-model.trim="tag" type="text" placeholder="latest" :disabled="uploading" class="iu-input" />
          </div>
        </div>

        <div class="iu-field">
          <label class="iu-label">跨仓库复用（可选）</label>
          <input v-model.trim="mountFrom" type="text" placeholder="testproj/base, testproj/common" :disabled="uploading" class="iu-input" />
          <div class="iu-sub-label">默认自动搜索所有项目里同名镜像的 repo（mount 零传输复用）；可在此额外指定 repo（逗号分隔）</div>
          <label class="iu-check">
            <input type="checkbox" v-model="fullLibReuse" :disabled="uploading" />
            <span>全库复用（跨不同镜像名复用层）</span>
          </label>
          <div class="iu-sub-label">勾选后先扫全库建"层 digest → 源 repo"表（请求数 = repo 数 + tag 数，大库约数分钟），会话内缓存；共享层零传输复用</div>
        </div>

        <div class="iu-field">
          <label class="iu-label">鉴权</label>
          <select v-model="authType" :disabled="uploading" class="iu-input">
            <option value="none">匿名（不填）</option>
            <option value="basic">账号密码（Basic）</option>
            <option value="bearer">Bearer Token</option>
          </select>
          <template v-if="authType === 'basic'">
            <input v-model.trim="username" type="text" placeholder="用户名（如 admin）" :disabled="uploading" class="iu-input iu-sub" />
            <input v-model="password" type="password" placeholder="密码" :disabled="uploading" class="iu-input" />
          </template>
          <template v-if="authType === 'bearer'">
            <input v-model.trim="token" type="password" placeholder="Bearer token" :disabled="uploading" class="iu-input" />
          </template>
        </div>

        <div class="iu-field">
          <label class="iu-label">性能（压缩核数 / 上传并行度）</label>
          <div class="iu-row2">
            <div>
              <div class="iu-sub-label">压缩核数（多核 gzip）</div>
              <select v-model.number="compressWorkers" :disabled="uploading" class="iu-input">
                <option :value="1">1 核</option>
                <option :value="2">2 核（默认）</option>
                <option :value="4">4 核</option>
                <option :value="8">8 核</option>
              </select>
            </div>
            <div>
              <div class="iu-sub-label">上传并行度（同时传几层）</div>
              <select v-model.number="uploadConcurrency" :disabled="uploading" class="iu-input">
                <option :value="1">1</option>
                <option :value="2">2</option>
                <option :value="4">4（默认）</option>
                <option :value="8">8</option>
                <option :value="16">16</option>
                <option :value="32">32</option>
              </select>
            </div>
          </div>
        </div>
      </div>

      <!-- 按钮 + 进度 -->
      <div class="iu-foot">
        <button class="iu-btn" :disabled="uploading" @click="handleUpload">
          {{ uploading ? '上传中…' : '开始上传' }}
        </button>
        <button v-if="uploading" class="iu-btn iu-btn-cancel" @click="abortCtrl?.abort()">取消上传</button>

        <div v-if="uploading || progress.phase" class="iu-progress">
          <div class="iu-progress-top">
            <span class="iu-phase">{{ phaseText }}</span>
            <span v-if="progress.totalLayers > 0" class="iu-layers">层 {{ progress.layerIndex }}/{{ progress.totalLayers }}</span>
            <span class="iu-pct">{{ percent }}%</span>
          </div>
          <div class="iu-bar"><div class="iu-bar-fill" :style="{ width: percent + '%' }"></div></div>
          <div class="iu-progress-info">
            <div v-if="progress.phase === 'libscan'">扫描全库<template v-if="progress.libScan"> · tags {{ progress.libScan.tagsDone }}/{{ progress.libScan.tagsTotal }}</template></div>
            <div v-else-if="progress.phase === 'scanning' && progress.scanEntries != null">后台扫描中 (不卡页面) · 已扫 {{ progress.scanEntries }} 条目 · 已读取 {{ formatBytes(progress.scanDecompressed || 0) }}<template v-if="elapsedText"> · 已用 {{ elapsedText }}</template></div>
            <div v-else>已传 {{ formatBytes(uploadedBytes) }} / 共 {{ progress.totalLayers }} 层 · 已用 {{ elapsedText }}<template v-if="memText"> · 内存 {{ memText }}</template><template v-if="progress.scanTotal"> · 已读取 {{ formatBytes(progress.scanTotal) }}</template></div>
            <div v-if="speedText">速率 {{ speedText }} · {{ etaText }}</div>
          </div>
          <!-- docker push 式: 每层一行 (digest + 状态 + 文本进度条), 最多 10 行, 超出右侧滚动 -->
          <div v-if="progress.layerStates && progress.layerStates.length" class="iu-layerlist">
            <div v-for="(ls, i) in progress.layerStates" :key="i" class="iu-layer-row" :class="ls && ('ls-' + ls.status)">
              <span class="iu-layer-idx">{{ i + 1 }}</span>
              <span class="iu-layer-digest" :title="ls && ls.digest ? ls.digest : ''">
                <template v-if="ls && ls.digest">{{ ls.digest.slice(7, 19) }}</template>
                <template v-else>· · ·</template>
              </span>
              <span class="iu-layer-status">
                <template v-if="!ls">Waiting</template>
                <template v-else-if="ls.status === 'compressing'">Preparing</template>
                <template v-else-if="ls.status === 'uploading'">Pushing {{ textBar(ls) }} {{ fmtBytesShort(ls.bytes || 0) }}/{{ fmtBytesShort(ls.size || 0) }}</template>
                <template v-else-if="ls.status === 'done'">Pushed</template>
                <template v-else-if="ls.status === 'mounted' || ls.status === 'skipped'">Layer already exists</template>
                <template v-else-if="ls.status === 'retrying'">Retrying</template>
                <template v-else-if="ls.status === 'failed'">Error</template>
              </span>
              <span class="iu-layer-pct">
                <template v-if="ls && (ls.status === 'done' || ls.status === 'mounted' || ls.status === 'skipped')">✔ 完成<template v-if="ls.elapsedMs != null"> · {{ fmtMs(ls.elapsedMs) }}</template></template>
                <template v-else-if="ls && ls.status === 'compressing'">压缩中</template>
                <template v-else-if="ls && ls.status === 'failed'">✕ 失败</template>
              </span>
              <span v-if="ls && ls.mode" class="iu-layer-mode" :class="'mode-' + ls.mode"
                :title="ls.mode === 'parallel' ? '小层缓冲进内存, Worker 并行压缩+上传' : '大层/已压缩层, 边解压边串行上传 (digest 传完才出)'">
                {{ ls.mode === 'parallel' ? '并行上传' : '边解压边传' }}
              </span>
            </div>
          </div>
        </div>

        <div v-if="digest" class="iu-result iu-success">
          <div><b>✅ 上传成功</b><span v-if="totalElapsed" class="iu-elapsed"> · 总耗时 {{ fmtMs(totalElapsed) }}</span></div>
          <div class="iu-digest">{{ digest }}</div>
        </div>
        <div v-if="validationError" class="iu-result iu-warn">⚠️ {{ validationError }}</div>
        <div v-if="errorMsg" class="iu-result iu-error"><b>❌ 上传失败</b><div>{{ errorMsg }}</div></div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, reactive, ref } from 'vue';
import { OciClient } from '../ociClient';

defineOptions({ name: 'ImageUpload' });

const props = defineProps({
  // OCI registry 基础地址，默认走 nginx 反代的 /v2/
  baseUrl: {
    type: String,
    default: '/v2',
  },
});

// 表单状态
const fileInput = ref(null);
const file = ref(null);
const project = ref('');
const image = ref('');
const tag = ref('latest');
const mountFrom = ref(''); // 跨仓库复用候选 repo（逗号分隔）
const mountFromList = computed(() => mountFrom.value.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean));
const fullLibReuse = ref(false); // 全库复用: 扫全库, 跨不同镜像名复用层
const token = ref('');
const authType = ref('none'); // none | basic | bearer
const compressWorkers = ref(2); // 压缩核数 (gzip+sha 并行) 默认 2c
const uploadConcurrency = ref(4); // 上传并行度 (同时传几层) 默认 4 并行
const username = ref('');
const password = ref('');

// 上传状态
const uploading = ref(false);
const digest = ref('');
const errorMsg = ref('');
const totalElapsed = ref(0); // 上传总耗时 (ms)
let abortCtrl = null; // AbortController (script 作用域, 模板可访问 abortCtrl?.abort())
const progress = reactive({
  layerIndex: 0,
  totalLayers: 0,
  layerBytes: 0,
  totalBytes: 0,
  phase: '',
  layerStates: [],
  libScan: null, // 全库扫描进度 {repos, tagsDone, tagsTotal}
  memInflight: 0, // 在途内存字节 (客户端统计: 压缩中原始层 + 上传中压缩 blob)
});

// 速率 + ETA 状态（模块级, 不受 reset）
let startTs = 0; // 上传开始时间
const speedSamples = []; // {t, bytes} 滑窗样本, 算最近 15s 实际网络速率

// 每 100ms tick 一次的响应式时钟: 驱动"已用/层耗时"实时走秒显示
// (显示精度 0.1s, 100ms tick 让小数位平滑递增而不是每秒跳 1.0s)
const nowTs = ref(0);
let tickTimer = null;
function startTicker() {
  stopTicker();
  nowTs.value = Date.now();
  tickTimer = setInterval(() => { nowTs.value = Date.now(); }, 100);
}
function stopTicker() {
  if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
}

// 整体百分比: 按各层实际状态累加。
// 注意: gzip 流式路径按 tar 内顺序处理层, 与 manifest 顺序不同, layerIndex 会跳变,
// 不能用 "layerIndex-1 = 已完成层数" 推算 (那会让总进度倒退)。
// 每层进度取高水位 (只增不减), 保证总进度单调。
let layerFracHw = [];
function layerFrac(ls) {
  if (!ls) return 0;
  if (ls.status === 'done' || ls.status === 'mounted' || ls.status === 'skipped') return 1;
  // 只有"上传中"才按 已发字节/层大小 计进度; 压缩中/待处理 = 0 (还没发网络,
  // 否则并行压缩会让进度领先于实际网络传输, ETA 失真)
  if (ls.status === 'uploading' && ls.size > 0) return Math.min(1, (ls.bytes || 0) / ls.size);
  return 0;
}
const percent = computed(() => {
  if (progress.phase === 'manifest') return 100;
  const states = progress.layerStates || [];
  const total = progress.totalLayers || states.length;
  if (total === 0) {
    if (progress.totalBytes > 0) return Math.floor((progress.layerBytes / progress.totalBytes) * 100);
    return 0;
  }
  let done = 0;
  for (let i = 0; i < total; i++) {
    const f = layerFrac(states[i]);
    if (f > (layerFracHw[i] || 0)) layerFracHw[i] = f;
    done += layerFracHw[i] || 0;
  }
  return Math.min(99, Math.floor((done / total) * 100));
});

// 已传总字节 (实际网络字节): 完成层算 size, 进行中只算 "uploading" 的 bytes。
// 压缩中的 bytes 是已生成的压缩字节, 还没发网络, 不能计入 (否则"已传"/速率虚高)。
const uploadedBytes = computed(() => {
  let sum = 0;
  for (const ls of progress.layerStates || []) {
    if (!ls) continue;
    if (ls.status === 'done' || ls.status === 'mounted' || ls.status === 'skipped') sum += ls.size || 0;
    else if (ls.status === 'uploading') sum += ls.bytes || 0;
  }
  return sum;
});

// 最近 30s 实际网络速率 (bytes/s): (时间, 累计已发字节) 样本滑窗。
// 窗口取 30s: 进度事件稀疏 (每 4MB 块一次, 慢网络下 3~8s 一个), 15s 窗口常不足 2 个样本。
// nowTs 每 100ms tick 驱动重算; 窗口不足 2s / 传输量 <512KB 时返回 0 (避免冷启动算出离谱 ETA)。
const recentSpeed = computed(() => {
  const now = nowTs.value;
  while (speedSamples.length && now - speedSamples[0].t > 30000) speedSamples.shift();
  if (speedSamples.length < 2) return 0;
  const first = speedSamples[0];
  const last = speedSamples[speedSamples.length - 1];
  const dt = (last.t - first.t) / 1000;
  const db = last.bytes - first.bytes;
  if (dt < 2 || db < 512 * 1024) return 0;
  return db / dt;
});

// 预计剩余时间 (ETA): 剩余字节 ÷ 最近实际速率。
// 旧公式从起点线性外推 (elapsed × (100-pct)/pct), 压缩/上传重叠时失真
// (压缩进度被算成传输进度, ETA 会乐观到离谱)。
const etaText = computed(() => {
  if (!progress.phase || progress.phase === 'manifest') return '';
  if (percent.value >= 100) return '完成中...';
  const speed = recentSpeed.value;
  if (speed <= 0) return '计算中...';
  const remaining = Math.max(0, progress.totalBytes - uploadedBytes.value);
  if (remaining <= 0) return '即将完成...';
  return '预计还需 ' + fmtDuration(remaining / speed);
});

// 已用时间: 上传中实时走秒 (nowTs 每秒 tick), 完成后冻结为最终总耗时
const elapsedText = computed(() => {
  if (!startTs) return '';
  if (totalElapsed.value > 0) return fmtMs(totalElapsed.value); // 冻结
  return fmtMs(Math.max(0, nowTs.value - startTs)); // 实时
});

// docker push 式文本进度条: [=====>                    ]
function textBar(ls) {
  const W = 24;
  const p = ls && ls.size ? Math.min(1, (ls.bytes || 0) / ls.size) : 0;
  if (p >= 1) return '[' + '='.repeat(W) + ']';
  const filled = Math.floor(p * W);
  return '[' + '='.repeat(filled) + '>' + ' '.repeat(W - filled - 1) + ']';
}

// 紧凑字节 (无空格, 1 位小数): 150.8MB
function fmtBytesShort(n) {
  if (!n || n <= 0) return '0B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i += 1; }
  return n.toFixed(i === 0 ? 0 : 1) + units[i];
}

// 当前速率: 最近 15s 实际网络速率 (与 ETA 同源)
const speedText = computed(() => {
  if (!progress.phase || startTs === 0) return '';
  const speed = recentSpeed.value;
  if (speed <= 0) return '';
  return formatBytes(speed) + '/s';
});

// 内存占用 (近似): 页面 JS 堆 + 在途层字节 (客户端统计)。
// 注意: performance.memory 不计 ArrayBuffer backing store (层字节/压缩 blob 都不在 JS 堆里),
// 所以必须加上客户端上报的 memInflight 才接近上传实际占用的内存。
const memText = computed(() => {
  if (!uploading.value) return ''; // 只在上传中显示; 完成/中止后不再显示
  const heap = (typeof performance !== 'undefined' && performance.memory) ? performance.memory.usedJSHeapSize : 0;
  const total = heap + (progress.memInflight || 0);
  if (total <= 0) return '';
  return formatBytes(total);
});

function fmtDuration(sec) {
  if (sec < 60) return Math.ceil(sec) + ' 秒';
  if (sec < 3600) return Math.floor(sec / 60) + ' 分 ' + Math.ceil(sec % 60) + ' 秒';
  return Math.floor(sec / 3600) + ' 时 ' + Math.ceil((sec % 3600) / 60) + ' 分';
}

// 毫秒 -> 人类可读 (850ms / 1.2s / 1m23s)
function fmtMs(ms) {
  if (ms == null || !isFinite(ms)) return '';
  if (ms < 1000) return Math.round(ms) + 'ms';
  const s = ms / 1000;
  if (s < 60) return s.toFixed(1) + 's';
  return Math.floor(s / 60) + 'm' + Math.ceil(s % 60) + 's';
}

// phase 中文映射
const phaseMap = {
  libscan: '扫描全库（建层复用表）',
  scanning: '解析包结构',
  config: '上传配置',
  compressing: '压缩层',
  uploading: '上传层',
  mounted: '复用层(mount)',
  manifest: '提交镜像清单',
};

const phaseText = computed(() => phaseMap[progress.phase] || progress.phase || '准备中');

// 选择文件
function onFileChange(e) {
  const selected = e.target.files && e.target.files[0];
  file.value = selected || null;
  digest.value = '';
  errorMsg.value = '';
  if (selected) probePreview(selected);
}

// 选文件后轻量解析预览 (层数 / 是否需压缩 / 预估时间)
const preview = reactive({ layerCount: 0, needsCompress: false, totalBytes: 0, format: '', isGzip: false, probing: false });
let previewClient = null;
async function probePreview(f) {
  preview.probing = true;
  preview.layerCount = 0; preview.needsCompress = false; preview.format = ''; preview.isGzip = false; preview.totalBytes = 0;
  try {
    if (!previewClient || previewClient._previewBase !== props.baseUrl) {
      previewClient = new OciClient({ baseUrl: props.baseUrl });
      previewClient._previewBase = props.baseUrl;
    }
    const r = await previewClient.probe(f);
    preview.layerCount = r.layerCount;
    preview.needsCompress = r.needsCompress;
    preview.format = r.format;
    preview.isGzip = !!r.isGzip;
    preview.totalBytes = r.totalBytes;
  } catch (err) {
    preview.totalBytes = f.size || 0;
  } finally {
    preview.probing = false;
  }
}

const previewChipText = computed(() => {
  if (preview.isGzip && preview.layerCount === 0) return '需先解压';
  if (preview.format === 'unknown') return '格式未知';
  return preview.needsCompress ? '需压缩' : '已压缩可直传';
});

const previewChipClass = computed(() => {
  if (preview.isGzip && preview.layerCount === 0) return 'chip-warn';
  if (preview.format === 'unknown') return 'chip-warn';
  return preview.needsCompress ? 'chip-warn' : 'chip-ok';
});

// 预估时间 (秒): 基于总字节 + 压缩核数 + 上传并行度
// 预估时间 (秒)。默认按 100Mbps 百兆网估算 (可改 BANDWIDTH_MBPS 调)。
const BANDWIDTH_MBPS = 100; // 默认百兆网; 千兆=1000, 万兆=10000
const estimateSecs = computed(() => {
  const bytes = preview.totalBytes || file.value?.size || 0;
  if (!bytes) return 0;
  const workers = Math.max(1, compressWorkers.value || 1);
  const conc = Math.max(1, uploadConcurrency.value || 1);
  const netRate = (BANDWIDTH_MBPS / 8) * 1024 * 1024; // bytes/s (带宽, 多连接共享不叠加)
  let secs;
  if (preview.needsCompress) {
    // 需压缩: 压缩时间(核数并行) + 上传时间(带宽)。两者部分重叠, 取较大 + 上传尾。
    const compRate = 1300 * 1024 * 1024 * workers; // gzip ~1.3GB/s/核
    const compSecs = bytes / compRate;
    const uploadSecs = bytes / netRate; // 压后体积 < 原始, 按原始估 (保守)
    secs = Math.max(compSecs, uploadSecs) + Math.min(compSecs, uploadSecs) * 0.2; // 重叠部分
  } else {
    // 已压缩: 纯上传, 受带宽限 (百兆网)
    secs = bytes / netRate;
  }
  return secs;
});
const estimateText = computed(() => {
  if (preview.probing) return '解析中...';
  if (estimateSecs.value <= 0) return '';
  return fmtDuration(estimateSecs.value) + `（按 ${BANDWIDTH_MBPS}M 百兆网估算）`;
});

// 字节格式化展示
function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${n.toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}

// 重置进度
function resetProgress() {
  progress.layerIndex = 0;
  progress.totalLayers = 0;
  progress.layerBytes = 0;
  progress.totalBytes = 0;
  progress.phase = '';
  progress.layerStates = [];
  progress.libScan = null;
  progress.memInflight = 0;
  layerFracHw = [];
  speedSamples.length = 0;
  totalElapsed.value = 0;
}

// 点击上传
// ===== 输入校验 (健壮性) =====
const validationError = ref('');
function validateInputs() {
  validationError.value = '';
  const re = /^[a-z0-9]+(?:[._/-][a-z0-9]+)*$/;
  if (!project.value) { validationError.value = '项目名不能为空'; return false; }
  if (!re.test(project.value)) { validationError.value = '项目名只能小写字母/数字/_.-/ (小写)'; return false; }
  if (project.value.length > 255) { validationError.value = '项目名超长 (>255)'; return false; }
  if (!image.value) { validationError.value = '镜像名不能为空'; return false; }
  if (!re.test(image.value)) { validationError.value = '镜像名只能小写字母/数字/_.-/ (小写)'; return false; }
  if (!tag.value) { validationError.value = 'Tag 不能为空'; return false; }
  if (!/^[\w][\w.-]{0,127}$/.test(tag.value)) { validationError.value = 'Tag 格式非法 (字母数字._-, 1-128)'; return false; }
  if (authType.value === 'basic') {
    if (!username.value) { validationError.value = 'Basic 鉴权需填用户名'; return false; }
    if (!password.value) { validationError.value = 'Basic 鉴权需填密码'; return false; }
  }
  if (authType.value === 'bearer') {
    if (!token.value) { validationError.value = 'Bearer 鉴权需填 token'; return false; }
  }
  return true;
}

async function handleUpload() {
  errorMsg.value = '';
  digest.value = '';
  validationError.value = '';

  if (!file.value) {
    errorMsg.value = '请选择一个 .tar 镜像文件';
    return;
  }
  if (!validateInputs()) return; // 校验失败, validationError 已显示

  // 报错/取消控制: 网络中断、关页面、点取消时 abort 全部 fetch
  abortCtrl = new AbortController();
  const onBeforeUnload = (e) => {
    abortCtrl.abort(); // 优雅中止全部网络请求
    e.preventDefault();
    e.returnValue = ''; // 浏览器会显示“离开此页会取消上传”的原生确认框
  };
  window.addEventListener('beforeunload', onBeforeUnload);
  const cleanup = () => window.removeEventListener('beforeunload', onBeforeUnload);

  uploading.value = true;
  resetProgress();
  startTs = Date.now();
  startTicker(); // 每秒 tick: 驱动"已用/层耗时"实时走秒

  try {
    // Build auth config from UI mode.
    let auth;
    if (authType.value === 'basic' && username.value) {
      auth = { type: 'basic', user: username.value, pass: password.value };
    } else if (authType.value === 'bearer' && token.value) {
      auth = { type: 'bearer', token: token.value };
    }
    const client = new OciClient({
      baseUrl: props.baseUrl,
      auth,
      token: authType.value === 'bearer' ? (token.value || undefined) : undefined,
      compressWorkers: compressWorkers.value || 1,
      uploadConcurrency: uploadConcurrency.value || 1,
      fullLibReuse: fullLibReuse.value,
      abortSignal: abortCtrl.signal,
    });

    const result = await client.uploadImage(
      file.value,
      { project: project.value, image: image.value, tag: tag.value, mountFrom: mountFromList.value },
      (p) => {
        progress.layerIndex = p.layerIndex ?? 0;
        progress.totalLayers = p.totalLayers ?? 0;
        progress.layerBytes = p.layerBytes ?? 0;
        progress.totalBytes = p.totalBytes ?? 0;
        progress.phase = p.phase || '';
        if (p.layerStates) progress.layerStates = p.layerStates.slice();
        if (p.libScan) progress.libScan = p.libScan;
        if (p.scanEntries != null) progress.scanEntries = p.scanEntries;
        if (p.scanDecompressed != null) progress.scanDecompressed = p.scanDecompressed;
        if (p.scanTotal != null) progress.scanTotal = p.scanTotal;
        if (p.memInflight != null) progress.memInflight = p.memInflight;
        if (p.elapsedMs != null) totalElapsed.value = p.elapsedMs;
        // ETA 速率样本: (时间, 累计实际已发字节); 窗口裁剪在 recentSpeed 里做
        speedSamples.push({ t: Date.now(), bytes: uploadedBytes.value });
        if (speedSamples.length > 5000) speedSamples.splice(0, speedSamples.length - 5000);
      },
    );

    digest.value = typeof result === 'string' ? result : (result?.digest || JSON.stringify(result));
    totalElapsed.value = result?.elapsedMs || (Date.now() - startTs);
    progress.phase = 'manifest';
    progress.layerBytes = progress.totalBytes;
  } catch (err) {
    // 优雅中止：用户取消/关页面/网络中断 -> AbortError，提示友好而不是抛原始错误
    if (err?.name === 'AbortError' || (err?.message && err.message.includes('aborted'))) {
      errorMsg.value = '上传已中断（已传层会被 registry 去重，下次可继续）';
    } else {
      errorMsg.value = err?.message || String(err);
    }
  } finally {
    cleanup(); // 移除 beforeunload 监听
    stopTicker(); // 停止走秒: 总耗时冻结为最终值
    uploading.value = false;
  }
}
</script>

<style scoped>
/* ===== 整体卡片 ===== */
.iu { max-width: 600px; margin: 0 auto; padding: 8px; }
.iu-card {
  background: #fff; border: 1px solid #e5e8ee; border-radius: 12px;
  box-shadow: 0 2px 12px rgba(0,0,0,0.04); overflow: hidden;
  font-family: -apple-system, "PingFang SC", "Microsoft YaHei", "Segoe UI", Arial, sans-serif;
}
/* 头部 */
.iu-head {
  padding: 16px 20px; border-bottom: 1px solid #eef1f5;
  background: linear-gradient(180deg,#fafbfc,#fff);
}
.iu-title { display: flex; align-items: center; gap: 12px; }
.iu-title-ic { font-size: 28px; }
.iu-title-txt { font-size: 18px; font-weight: 700; color: #1f2933; }
.iu-title-sub { font-size: 12px; color: #8b95a5; margin-top: 2px; }
/* 主体 */
.iu-body { padding: 18px 20px; display: flex; flex-direction: column; gap: 14px; }
.iu-field { display: flex; flex-direction: column; gap: 6px; }
.iu-label { font-size: 13px; font-weight: 600; color: #425062; }
.iu-check { display: flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 600; color: #425062; cursor: pointer; margin-top: 4px; }
.iu-check input { cursor: pointer; }
.iu-sub-label { font-size: 12px; color: #8b95a5; margin-bottom: 4px; }
.iu-input {
  width: 100%; box-sizing: border-box; padding: 8px 10px;
  border: 1px solid #d8dee8; border-radius: 8px; font-size: 14px;
  background: #fff; color: #1f2933; transition: border-color .15s, box-shadow .15s;
}
.iu-input:focus { outline: none; border-color: #2d7ff9; box-shadow: 0 0 0 3px rgba(45,127,249,0.12); }
.iu-input:disabled { background: #f5f6f8; color: #8b95a5; }
.iu-sub { margin-bottom: 6px; }
/* 文件选择 (方形上传区) */
.iu-file-box {
  aspect-ratio: 1 / 1;            /* 正方形 */
  max-height: 220px;             /* 不超出卡片太多 */
  border: 2px dashed #c3cbd6; border-radius: 12px;
  background: #fafbfc; display: flex; flex-direction: column;
  align-items: center; justify-content: center; gap: 8px;
  cursor: pointer; transition: border-color .15s, background .15s, transform .1s;
  text-align: center; padding: 16px; box-sizing: border-box;
}
.iu-file-box:hover { border-color: #2d7ff9; background: #f5f9ff; }
.iu-file-box.has-file { border-style: solid; border-color: #35734f; background: #f4fbf6; }
.iu-file-box:active { transform: scale(0.99); }
.iu-file-ic { font-size: 40px; line-height: 1; }
.iu-file-name { font-size: 14px; font-weight: 600; color: #1f2933; word-break: break-all; max-width: 90%; }
.iu-file-size { font-size: 12px; color: #8b95a5; }
/* 预览卡片 */
.iu-preview {
  background: #f8fafc; border: 1px solid #e5e8ee; border-radius: 10px;
  padding: 12px 14px; display: flex; flex-direction: column; gap: 8px;
}
.iu-preview-pending { color: #8b95a5; font-size: 13px; }
.iu-preview-row { display: flex; align-items: center; gap: 8px; font-size: 13px; flex-wrap: wrap; }
.iu-preview-row b { color: #1f2933; }
.iu-preview-note { font-size: 12px; color: #8b95a5; }
.iu-chip {
  font-size: 11px; padding: 2px 8px; border-radius: 10px; font-weight: 600;
}
.chip-warn { background: #fff3e0; color: #b57515; }
.chip-ok { background: #e6f7ec; color: #35734f; }
.chip-info { background: #e8f0fe; color: #2a6dd1; }
/* 行布局 */
.iu-row3 { display: flex; gap: 10px; }
.iu-row3 > .iu-field { flex: 1; }
.iu-field-tag { flex: 0 0 110px; }
.iu-row2 { display: flex; gap: 10px; }
.iu-row2 > div { flex: 1; }
.iu-muted { font-size: 12px; color: #8b95a5; }
/* 底部 */
.iu-foot { padding: 16px 20px 20px; border-top: 1px solid #eef1f5; background: #fafbfc; }
.iu-btn {
  width: 100%; padding: 11px; background: #2d7ff9; color: #fff;
  border: none; border-radius: 8px; font-size: 15px; font-weight: 600;
  cursor: pointer; transition: background .15s;
}
.iu-btn:hover:not(:disabled) { background: #1e6fe0; }
.iu-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.iu-btn-cancel {
  width: 100%; margin-top: 8px; padding: 11px; background: #ef4444; color: #fff;
  border: none; border-radius: 8px; font-size: 15px; font-weight: 600;
  cursor: pointer; transition: background .15s;
}
.iu-btn-cancel:hover { background: #dc2626; }
/* 进度 */
.iu-progress { margin-top: 14px; }
.iu-progress-top { display: flex; align-items: center; gap: 10px; font-size: 13px; margin-bottom: 6px; }
.iu-phase { font-weight: 600; color: #425062; }
.iu-layers { color: #8b95a5; }
.iu-pct { margin-left: auto; font-weight: 700; color: #2d7ff9; font-size: 15px; }
.iu-bar { width: 100%; height: 12px; background: #eef1f5; border-radius: 6px; overflow: hidden; }
.iu-bar-fill { height: 100%; background: linear-gradient(90deg,#2d7ff9,#4a90e2); transition: width .2s ease; border-radius: 6px; }
.iu-progress-info { margin-top: 6px; font-size: 12px; color: #6b7280; line-height: 1.7; }
/* 结果 */
.iu-result { margin-top: 12px; padding: 12px 14px; border-radius: 10px; font-size: 14px; line-height: 1.6; word-break: break-all; }
.iu-success { background: #e6f7ec; border: 1px solid #b7e1b7; color: #2f6b46; }
.iu-warn { background: #fff8e6; border: 1px solid #f2dd9b; color: #8a6d1a; }
.iu-error { background: #fdecec; border: 1px solid #f2caca; color: #c53030; }
.iu-digest { font-family: "SF Mono", Consolas, monospace; font-size: 12px; margin-top: 4px; color: #425062; }
.iu-elapsed { color: #8b95a5; font-size: 12px; font-weight: 400; }
/* docker push 式: 每层一行 (digest + 状态 + 文本进度条), 最多 10 行, 超出右侧滚动 */
.iu-layerlist { margin-top: 12px; display: flex; flex-direction: column; gap: 6px; max-height: 254px; overflow-y: auto; padding-right: 4px; }
.iu-layer-row {
  display: grid; grid-template-columns: 20px 88px 1fr 96px 72px;
  align-items: center; gap: 8px; font-size: 12px; line-height: 20px;
}
.iu-layer-idx { font-weight: 700; color: #8b95a5; text-align: right; }
.iu-layer-digest { font-family: "SF Mono",Consolas,monospace; color: #425062; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.iu-layer-status { font-family: "SF Mono",Consolas,monospace; font-size: 11px; color: #425062; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.iu-layer-row.ls-uploading .iu-layer-status { color: #2d7ff9; }
.iu-layer-row.ls-compressing .iu-layer-status { color: #8b95a5; }
.iu-layer-row.ls-done .iu-layer-status { color: #35734f; }
.iu-layer-row.ls-mounted .iu-layer-status { color: #6b46c1; }
.iu-layer-row.ls-failed .iu-layer-status { color: #c53030; }
.iu-layer-row.ls-retrying .iu-layer-status { color: #b57515; }
.iu-layer-pct { color: #6b7280; font-size: 11px; text-align: right; white-space: nowrap; }
.iu-layer-row.ls-done .iu-layer-pct { color: #35734f; font-weight: 600; }
.iu-layer-row.ls-mounted .iu-layer-pct { color: #6b46c1; font-weight: 600; }
.iu-layer-row.ls-failed .iu-layer-pct { color: #c53030; }
.iu-layer-row.ls-retrying .iu-layer-pct { color: #b57515; }
/* 层路径标注: 并行上传 (小层缓冲+Worker 并行) / 边解压边传 (大层串行流式) */
.iu-layer-mode { font-size: 11px; text-align: center; white-space: nowrap; padding: 1px 6px; border-radius: 8px; }
.iu-layer-mode.mode-parallel { color: #2d7ff9; background: #eaf2fe; }
.iu-layer-mode.mode-stream { color: #8a6d1a; background: #fff8e6; }
</style>
