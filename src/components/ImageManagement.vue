<template>
  <div class="iu">
    <div class="iu-card">
      <!-- 头部 -->
      <div class="iu-head">
        <div class="iu-title">
          <svg class="iu-title-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="24" height="24">
  <rect x="3" y="3" w="18" h="18" rx="2" ry="2"/>
  <circle cx="8.5" cy="8.5" r="1.5"/>
  <polyline points="21 15 16 10 5 21"/>
</svg>
          <div>
            <div class="iu-title-txt">镜像管理</div>
            <div class="iu-title-sub">浏览仓库 · 按项目/镜像/Tag 筛选 · 查看详情 · 删除</div>
          </div>
        </div>
      </div>

      <!-- 基本信息区：Registry 地址 + 鉴权 -->
      <div class="iu-body">
        <div class="iu-field">
          <label class="iu-label">鉴权</label>
          <select v-model="authType" class="iu-input iu-sub">
            <option value="none">匿名（不填）</option>
            <option value="basic">账号密码（Basic）</option>
            <option value="bearer">Bearer Token</option>
          </select>
          <template v-if="authType === 'basic'">
            <input v-model.trim="username" type="text" placeholder="用户名（如 admin）" class="iu-input iu-sub" />
            <input v-model="password" type="password" placeholder="密码" class="iu-input" />
          </template>
          <template v-if="authType === 'bearer'">
            <input v-model.trim="token" type="password" placeholder="Bearer token" class="iu-input" />
          </template>
        </div>

        <div class="iu-scan-card">
          <div class="iu-field">
            <label class="iu-label">筛选（项目名 / 镜像名 / Tag，可组合）</label>
          <div class="iu-row3">
            <div style="flex: 1;">
              <input v-model.trim="filterRepo" type="text" placeholder="项目名（模糊）" class="iu-input" />
            </div>
            <div style="flex: 1;">
              <input v-model.trim="filterImage" type="text" placeholder="镜像名（模糊）" class="iu-input" />
            </div>
            <div style="flex: 1;">
              <input v-model.trim="filterTag" type="text" placeholder="Tag（模糊）" class="iu-input" />
            </div>
            <div class="iu-field-tag">
              <button class="iu-btn iu-btn-outline" @click="applyFilters">应用筛选</button>
              <button class="iu-btn iu-btn-outline iu-btn-sm" @click="resetFilters">重置</button>
            </div>
          </div>
          <div class="iu-filter-hint">
            匹配 {{ filteredGroups.length }} / {{ groupedImages.length }} 条镜像
          </div>
          </div>
        </div>

        <!-- 磁盘用量: 初始为空, 点"获取"才扫全库统计 -->
        <div v-if="loaded" class="iu-usage">
          <div class="iu-usage-total">
            💾 仓库总磁盘用量
            <template v-if="usageLoading"><span class="iu-muted">统计中…</span></template>
            <template v-else-if="totalUsageBytes > 0"><b>{{ formatBytes(totalUsageBytes) }}</b><span class="iu-muted">（去重后）</span></template>
            <template v-else><span class="iu-muted">未统计</span></template>
          </div>
          <div v-if="!usageLoading && totalUsageBytes > 0" class="iu-usage-projects">
            <span v-for="p in projectUsage" :key="p.repo" class="iu-usage-chip">{{ p.repo }} {{ formatBytes(p.bytes) }}</span>
          </div>
          <div class="iu-usage-note">
            <button class="iu-btn iu-btn-sm iu-btn-outline" :disabled="usageLoading" @click="scanUsage">
              {{ usageLoading ? '统计中…' : (totalUsageBytes > 0 ? '重新获取' : '获取') }}
            </button>
            <span>按各镜像 manifest 引用的 blob 去重求和；跨项目共享的层在每个项目里各计一次</span>
          </div>
        </div>

        <!-- 错误提示 -->
        <div v-if="errorMsg" class="iu-result iu-error"><b>❌ 错误</b><div>{{ errorMsg }}</div></div>
        <!-- 成功提示 -->
        <div v-if="successMsg" class="iu-result iu-success"><b>✅</b><div>{{ successMsg }}</div></div>

        <!-- 镜像列表 (同一镜像多 Tag 合一行, Tag 列放所有 Tag) -->
        <div v-if="filteredGroups.length === 0 && !loading && loaded" class="iu-empty">
          暂无匹配的镜像
        </div>
        <div v-if="filteredGroups.length > 0" class="iu-table-card">
          <table class="iu-table">
          <thead>
            <tr>
              <th>项目名</th>
              <th>镜像名</th>
              <th>Tag</th>
              <th>架构</th>
              <th>Digest</th>
              <th>大小</th>
              <th>镜像构建时间</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(g, i) in pagedGroups" :key="i" class="iu-table-row" @click="selectImage(g.entries[0])">
              <td class="iu-table-cell"><span class="iu-table-repo">{{ g.project }}</span></td>
              <td class="iu-table-cell">{{ g.image }}</td>
              <td class="iu-table-cell">
                <div class="iu-tag-chips">
                  <span v-for="e in g.entries" :key="e.tag" class="iu-tag-chip"
                        :class="{ active: selectedImage && selectedImage.ref === e.ref }"
                        :title="'查看 ' + e.tag + ' 详情'" @click.stop="selectImage(e)">
                    {{ e.tag }}
                    <span class="iu-tag-chip-x" :title="'删除 Tag ' + e.tag" @click.stop="openDeleteTag(e)">×</span>
                  </span>
                </div>
              </td>
              <td class="iu-table-cell"><span class="iu-table-arch">{{ g.entries[0].platforms }}</span></td>
              <td class="iu-table-cell">
                <span class="iu-table-digest" :title="g.entries[0].digest">{{ g.entries[0].digest.slice(7, 19) }}…</span>
              </td>
              <td class="iu-table-cell">{{ formatBytes(g.entries[0].size) }}</td>
              <td class="iu-table-cell">{{ g.entries[0].uploadTime || '未知' }}</td>
              <td class="iu-table-cell">
                <div class="iu-table-actions">
                  <button class="iu-btn iu-btn-sm iu-btn-outline" @click.stop="openAddTag(g.entries[0])">➕ 新增 Tag</button>
                  <button class="iu-btn iu-btn-sm iu-btn-outline" @click.stop="openEditTag(g.entries[0])">✏️ 改 Tag</button>
                  <button class="iu-btn iu-btn-sm iu-btn-danger" @click.stop="confirmDeleteGroup(g)">🗑️ 删镜像</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
        </div>

        <!-- 分页: 默认 10 行/页, 可选 5/10/20/50 -->
        <div v-if="filteredGroups.length > 0" class="iu-pager">
          <span class="iu-pager-info">共 {{ filteredGroups.length }} 条镜像 · 第 {{ safePage }} / {{ totalPages }} 页</span>
          <div class="iu-pager-right">
            <select :value="pageSize" class="iu-input iu-pager-size" @change="onPageSizeChange($event)">
              <option :value="5">5 行/页</option>
              <option :value="10">10 行/页</option>
              <option :value="20">20 行/页</option>
              <option :value="50">50 行/页</option>
            </select>
            <button class="iu-btn iu-btn-sm iu-btn-outline" :disabled="safePage <= 1" @click="page = safePage - 1">‹ 上一页</button>
            <button class="iu-btn iu-btn-sm iu-btn-outline" :disabled="safePage >= totalPages" @click="page = safePage + 1">下一页 ›</button>
          </div>
        </div>

        <!-- 选中后的详情面板 -->
        <div v-if="selectedImage" class="iu-detail">
          <div class="iu-detail-header">
            <div>
              <div class="iu-detail-title">{{ selectedImage.project }}/{{ selectedImage.image }}:{{ selectedImage.tag }}</div>
              <div class="iu-detail-sub">Digest：{{ selectedImage.digest }}</div>
              <div class="iu-detail-url">🔗 完整 URL：{{ fullImageUrl }}</div>
            </div>
            <div class="iu-detail-actions">
              <button class="iu-btn iu-btn-sm iu-btn-outline" @click="selectedImage = null">← 返回列表</button>
              <button class="iu-btn iu-btn-sm iu-btn-danger" @click="openDeleteTag(selectedImage)">🏷️ 删除此 Tag</button>
            </div>
          </div>

          <!-- 多架构变体 -->
          <div v-if="selectedImage?.isIndex && variants.length" class="iu-manifest-section">
            <div class="iu-section-title">🏗️ 多架构变体 ({{ variants.length }})</div>
            <table class="iu-table iu-table-compact">
              <thead>
                <tr>
                  <th>#</th>
                  <th>架构/OS</th>
                  <th>Variant</th>
                  <th>Digest</th>
                  <th>Size</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(v, i) in variants" :key="i" class="iu-table-row" @click="selectVariant(v)">
                  <td class="iu-table-cell iu-table-num">{{ i + 1 }}</td>
                  <td class="iu-table-cell">{{ (v.platform?.architecture || '?') }}/{{ (v.platform?.os || '?') }}</td>
                  <td class="iu-table-cell">{{ v.platform?.variant || '—' }}</td>
                  <td class="iu-table-cell"><span class="iu-table-digest">{{ v.digest.slice(7, 19) }}…</span></td>
                  <td class="iu-table-cell">{{ formatBytes(v.size) }}</td>
                </tr>
              </tbody>
            </table>
          </div>

          <!-- 构建信息 -->
          <div v-if="configInfo && !configLoading" class="iu-manifest-section">
            <div class="iu-section-title">🏗️ 构建信息</div>
            <table class="iu-table iu-table-compact">
              <tbody>
                <tr class="iu-table-row"><td class="iu-table-cell" style="width:30%">架构</td><td class="iu-table-cell">{{ configInfo.architecture }}</td></tr>
                <tr class="iu-table-row"><td class="iu-table-cell">操作系统</td><td class="iu-table-cell">{{ configInfo.os }}</td></tr>
                <tr class="iu-table-row"><td class="iu-table-cell">创建时间</td><td class="iu-table-cell">{{ configInfo.created }}</td></tr>
                <tr class="iu-table-row"><td class="iu-table-cell">工作目录</td><td class="iu-table-cell">{{ configInfo.config?.WorkingDir || '—' }}</td></tr>
                <tr class="iu-table-row"><td class="iu-table-cell">用户</td><td class="iu-table-cell">{{ configInfo.config?.User || '—' }}</td></tr>
                <tr class="iu-table-row"><td class="iu-table-cell">入口点</td><td class="iu-table-cell">{{ arrayText(configInfo.config?.Entrypoint) }}</td></tr>
                <tr class="iu-table-row"><td class="iu-table-cell">命令</td><td class="iu-table-cell">{{ arrayText(configInfo.config?.Cmd) }}</td></tr>
                <tr class="iu-table-row"><td class="iu-table-cell">环境变量</td><td class="iu-table-cell" style="font-family:monospace;font-size:11px;max-height:120px;overflow:auto">{{ arrayText(configInfo.config?.Env, true) }}</td></tr>
                <tr class="iu-table-row"><td class="iu-table-cell">暴露端口</td><td class="iu-table-cell">{{ objectKeys(configInfo.config?.ExposedPorts) }}</td></tr>
              </tbody>
            </table>
          </div>
          <div v-if="configLoading" class="iu-empty" style="text-align:left;padding:8px 14px;">读取构建信息…</div>

          <div v-if="manifest" class="iu-manifest">
            <div class="iu-manifest-section">
              <div class="iu-section-title">📋 Manifest</div>
              <pre class="iu-json">{{ formatJson(manifest) }}</pre>
            </div>

            <div v-if="manifest.layers && manifest.layers.length" class="iu-manifest-section">
              <div class="iu-section-title">📦 Layers ({{ manifest.layers.length }})</div>
              <table class="iu-table iu-table-compact">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Digest</th>
                    <th>MediaType</th>
                    <th>Size</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="(layer, i) in manifest.layers" :key="i" class="iu-table-row">
                    <td class="iu-table-cell iu-table-num">{{ i + 1 }}</td>
                    <td class="iu-table-cell"><span class="iu-table-digest">{{ layer.digest.slice(7, 19) }}…</span></td>
                    <td class="iu-table-cell">{{ layer.mediaType }}</td>
                    <td class="iu-table-cell">{{ formatBytes(layer.size) }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>

        <!-- 删除镜像确认 (整镜像: 删全部 Tag) -->
        <div v-if="showDeleteGroup" class="iu-modal">
          <div class="iu-modal-content">
            <div class="iu-modal-title">⚠️ 确认删除镜像</div>
            <div class="iu-modal-body">
              即将删除 <b>{{ deleteGroup?.name }}</b> 的全部 {{ deleteGroup?.entries.length }} 个 Tag
              （{{ deleteGroup?.entries.map(e => e.tag).join(', ') }}），该操作不可逆。
            </div>
            <div class="iu-modal-actions">
              <button class="iu-btn iu-btn-sm iu-btn-outline" @click="showDeleteGroup = false">取消</button>
              <button class="iu-btn iu-btn-sm iu-btn-danger" @click="doDeleteGroup">确认删除</button>
            </div>
          </div>
        </div>
        <!-- 新增 Tag 弹窗 -->
        <div v-if="showAddTag" class="iu-modal">
          <div class="iu-modal-content">
            <div class="iu-modal-title">➕ 新增 Tag</div>
            <div class="iu-modal-body">
              为 <b>{{ addTagImg.ref }}</b> 新增一个 Tag（复制 manifest，原 Tag 保留）：
              <div style="margin-top:10px;">
                <input v-model="addTag" type="text" placeholder="新 Tag" class="iu-input" />
              </div>
            </div>
            <div class="iu-modal-actions">
              <button class="iu-btn iu-btn-sm iu-btn-outline" @click="showAddTag = false">取消</button>
              <button class="iu-btn iu-btn-sm" @click="doAddTag">确认新增</button>
            </div>
          </div>
        </div>
        <!-- 修改 Tag 弹窗 -->
        <div v-if="showEditTag" class="iu-modal">
          <div class="iu-modal-content">
            <div class="iu-modal-title">✏️ 修改 Tag</div>
            <div class="iu-modal-body">
              将 <b>{{ editTagImg.ref }}</b> 的 manifest 复制到新 Tag：
              <div style="margin-top:10px;">
                <input v-model="newTag" type="text" placeholder="新 Tag" class="iu-input" />
              </div>
            </div>
            <div class="iu-modal-actions">
              <button class="iu-btn iu-btn-sm iu-btn-outline" @click="showEditTag = false">取消</button>
              <button class="iu-btn iu-btn-sm" @click="doEditTag">确认修改</button>
            </div>
          </div>
        </div>

        <!-- 删除 Tag 弹窗 -->
        <div v-if="showDeleteTag" class="iu-modal">
          <div class="iu-modal-content">
            <div class="iu-modal-title">🏷️ 删除 Tag</div>
            <div class="iu-modal-body">
              删除 <b>{{ delTagRef }}</b> 的 Tag 引用（manifest 本身若被其他 Tag 引用则保留）。
            </div>
            <div class="iu-modal-actions">
              <button class="iu-btn iu-btn-sm iu-btn-outline" @click="showDeleteTag = false">取消</button>
              <button class="iu-btn iu-btn-sm iu-btn-danger" @click="doDeleteTag">确认删除 Tag</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, reactive, computed, onMounted } from 'vue';
import { OciClient } from '../ociClient.js';

// ===== 状态 =====
const baseUrl = ref('/v2'); // 相对路径，随页面主机/端口自动适配（同上传页）
const authType = ref('basic');
const username = ref('admin');
const password = ref('harbor123');
const token = ref('');
const errorMsg = ref('');
const successMsg = ref('');

const loading = ref(false);
const loaded = ref(false);

// 筛选条件
const filterRepo = ref('');
const filterImage = ref('');
const filterTag = ref('');

// 全量镜像列表（扁平：每条 = { project, image, tag, digest, size, uploadTime, name, ref }）
const allImages = ref([]);

// 磁盘用量: 整个仓库 (去重) + 每项目 (点"获取"才统计)
const totalUsageBytes = ref(0);
const projectUsage = ref([]); // [{ repo, bytes }]
const usageLoading = ref(false);

// 选中后的详情
const selectedImage = ref(null);
const manifest = ref(null);
const configInfo = ref(null); // 构建信息 (config JSON)
const configLoading = ref(false);
const variants = ref([]); // 多架构 index 的变体列表

// 删除镜像确认 (整镜像: 删全部 Tag)
const showDeleteGroup = ref(false);
const deleteGroup = ref(null);
// 新增 Tag 弹窗
const showAddTag = ref(false);
const addTagImg = ref(null);
const addTag = ref('');
// 修改 Tag 弹窗
const showEditTag = ref(false);
const editTagImg = ref(null);
const newTag = ref('');
// 删除 Tag 弹窗
const showDeleteTag = ref(false);
const delTagImg = ref(null);
const delTagRef = ref('');

const fullImageUrl = computed(() => {
  if (!selectedImage.value) return '';
  return `${baseUrl.value}/${selectedImage.value.name}/manifests/${selectedImage.value.tag}`;
});

// 数组/对象文本化
function arrayText(arr, multiLine = false) {
  if (!arr || !Array.isArray(arr)) return '—';
  if (arr.length === 0) return '—';
  return multiLine ? arr.join('\n') : arr.join(', ');
}
function objectKeys(obj) {
  if (!obj) return '—';
  return Object.keys(obj).join(', ') || '—';
}

// ===== 分组 (同一镜像多 Tag 合一行) + 筛选 + 分页 =====
const groupedImages = computed(() => {
  const map = new Map();
  for (const e of allImages.value) {
    if (!map.has(e.name)) map.set(e.name, { project: e.project, image: e.image, name: e.name, entries: [] });
    map.get(e.name).entries.push(e);
  }
  return [...map.values()];
});

const filteredGroups = computed(() => {
  const r = filterRepo.value.toLowerCase();
  const i = filterImage.value.toLowerCase();
  const t = filterTag.value.toLowerCase();
  return groupedImages.value.filter((g) => {
    if (r && !g.project.toLowerCase().includes(r)) return false;
    if (i && !g.image.toLowerCase().includes(i)) return false;
    if (t && !g.entries.some((e) => e.tag.toLowerCase().includes(t))) return false;
    return true;
  });
});

// 分页: 默认 10 行/页, 可选 5/10/20/50
const pageSize = ref(10);
const page = ref(1);
const totalPages = computed(() => Math.max(1, Math.ceil(filteredGroups.value.length / pageSize.value)));
const safePage = computed(() => Math.min(Math.max(1, page.value), totalPages.value));
const pagedGroups = computed(() => {
  const start = (safePage.value - 1) * pageSize.value;
  return filteredGroups.value.slice(start, start + pageSize.value);
});
function onPageSizeChange(e) {
  pageSize.value = Number(e.target.value) || 10;
  page.value = 1;
}

// ===== 工具 =====
function buildAuth() {
  if (authType.value === 'basic') return { type: 'basic', user: username.value, pass: password.value };
  if (authType.value === 'bearer') return { type: 'bearer', token: token.value };
  return { type: 'none' };
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let ix = 0;
  let n = bytes;
  while (n >= 1024 && ix < units.length - 1) {
    n /= 1024;
    ix += 1;
  }
  return `${n.toFixed(ix === 0 ? 0 : 2)} ${units[ix]}`;
}

function formatJson(obj) {
  return JSON.stringify(obj, null, 2);
}

// 解析 registry name 为 project/image（支持 a/b/c 多级，project=第一段，image=其余）
function splitName(name) {
  const parts = name.split('/');
  if (parts.length === 1) return { project: '', image: name };
  return { project: parts[0], image: parts.slice(1).join('/') };
}

// ===== 加载 =====
async function loadAll() {
  errorMsg.value = '';
  successMsg.value = '';
  loading.value = true;
  loaded.value = false;
  allImages.value = [];
  selectedImage.value = null;
  manifest.value = null;
  totalUsageBytes.value = 0;
  projectUsage.value = [];

  try {
    const client = new OciClient({
      baseUrl: baseUrl.value,
      auth: buildAuth(),
      abortSignal: new AbortController().signal,
    });

    // 1) 获取所有仓库
    const cat = await client.listRepositories();
    const repos = cat.repositories || [];

    // 2) 对每个仓库获取 tags，再获取每个 tag 的 manifest（digest/size/构建时间）
    for (const repo of repos) {
      try {
        const tagsData = await client.listTags(repo);
        const tags = tagsData.tags || [];
        for (const tag of tags) {
          try {
            const m = await client.getManifest(repo, tag);
            const manifestData = m.manifest;
            const { project, image } = splitName(repo);

            // 判断是否是 OCI image index（多架构）
            const mediaType = manifestData.mediaType || '';
            const isIndex = mediaType.includes('index');

            let size = 0;
            let platforms = [];
            let uploadTime = '未知';

            if (isIndex) {
              // 多架构 index：manifests 数组，每个带 platform + digest
              const variants = manifestData.manifests || [];
              platforms = variants.map(v => {
                const p = v.platform || {};
                return `${p.architecture || '?'}/${p.os || '?'}${p.variant ? '/' + p.variant : ''}`;
              });
              size = variants.reduce((s, v) => s + (v.size || 0), 0);
              // 取第一个子 manifest 的 config created 作为构建时间
              if (variants.length > 0) {
                try {
                  const firstDigest = variants[0].digest;
                  const sub = await client.getManifest(repo, firstDigest);
                  const cfgDigest = sub.manifest.config?.digest;
                  if (cfgDigest) {
                    const cfg = await client.getConfig(repo, cfgDigest);
                    if (cfg.created) uploadTime = cfg.created;
                  }
                } catch (e) {}
              }
            } else {
              // 单 manifest
              const layers = manifestData.layers || [];
              size = layers.reduce((s, l) => s + (l.size || 0), 0);
              const cfgDigest = manifestData.config?.digest;
              if (cfgDigest) {
                try {
                  const cfg = await client.getConfig(repo, cfgDigest);
                  if (cfg.created) uploadTime = cfg.created;
                  platforms = [`${cfg.architecture || '?'}/${cfg.os || '?'}`];
                } catch (e) {}
              }
            }

            allImages.value.push({
              project,
              image,
              tag,
              digest: m.digest || `sha256:unknown`,
              size,
              uploadTime,
              name: repo,
              ref: `${repo}:${tag}`,
              isIndex,
              platforms: platforms.join(', '),
            });
          } catch (e) {
            // 单个 tag 获取失败跳过
          }
        }
      } catch (e) {
        // 单个仓库获取失败跳过
      }
    }
  } catch (err) {
    errorMsg.value = err?.message || String(err);
  } finally {
    loading.value = false;
    loaded.value = true;
  }
}

function applyFilters() {
  // 仅改变 computed 过滤，无需重新加载
}

// ===== 磁盘用量: 点"获取"才扫全库统计 (按 blob digest 去重) =====
async function scanUsage() {
  if (usageLoading.value) return;
  usageLoading.value = true;
  errorMsg.value = '';
  try {
    const client = new OciClient({
      baseUrl: baseUrl.value,
      auth: buildAuth(),
      abortSignal: new AbortController().signal,
    });
    const blobSizes = new Map(); // digest -> size, 全仓库去重
    const projectBlobs = new Map(); // repo -> Map<digest, size>
    const addBlob = (repo, digest, size) => {
      if (!digest || !size) return;
      blobSizes.set(digest, size);
      if (!projectBlobs.has(repo)) projectBlobs.set(repo, new Map());
      projectBlobs.get(repo).set(digest, size);
    };

    const cat = await client.listRepositories();
    for (const repo of cat.repositories || []) {
      let tags = [];
      try {
        tags = (await client.listTags(repo)).tags || [];
      } catch (e) { continue; }
      for (const tag of tags) {
        try {
          const { manifest } = await client.getManifest(repo, tag);
          const isIndex = (manifest.mediaType || '').includes('index');
          if (isIndex) {
            // 多架构 index: 展开每个子 manifest 的 layers + config
            for (const v of manifest.manifests || []) {
              addBlob(repo, v.digest, v.size);
              try {
                const sub = await client.getManifest(repo, v.digest);
                for (const l of sub.manifest.layers || []) addBlob(repo, l.digest, l.size);
                const cfg = sub.manifest.config;
                if (cfg) addBlob(repo, cfg.digest, cfg.size);
              } catch (e) {}
            }
          } else {
            for (const l of manifest.layers || []) addBlob(repo, l.digest, l.size);
            const cfg = manifest.config;
            if (cfg) addBlob(repo, cfg.digest, cfg.size);
          }
        } catch (e) {
          // 单个 tag 失败跳过
        }
      }
    }

    totalUsageBytes.value = [...blobSizes.values()].reduce((s, n) => s + n, 0);
    projectUsage.value = [...projectBlobs.entries()]
      .map(([repo, m]) => ({ repo, bytes: [...m.values()].reduce((s, n) => s + n, 0) }))
      .sort((a, b) => b.bytes - a.bytes);
  } catch (err) {
    errorMsg.value = `磁盘用量统计失败: ${err?.message || err}`;
  } finally {
    usageLoading.value = false;
  }
}

function resetFilters() {
  filterRepo.value = '';
  filterImage.value = '';
  filterTag.value = '';
}

onMounted(() => {
  loadAll();
});

// ===== 选中详情 =====
async function selectImage(img) {
  selectedImage.value = img;
  manifest.value = null;
  errorMsg.value = '';
  loading.value = true;
  try {
    const client = new OciClient({
      baseUrl: baseUrl.value,
      auth: buildAuth(),
      abortSignal: new AbortController().signal,
    });
    const m = await client.getManifest(img.name, img.tag);
    manifest.value = m.manifest;
    variants.value = [];
    configInfo.value = null;
    configLoading.value = true;
    const isIdx = m.manifest.mediaType && m.manifest.mediaType.includes('index');
    if (isIdx) {
      // 多架构 index：manifests 数组，每个带 platform + digest
      variants.value = m.manifest.manifests || [];
      // 取第一个子 manifest 的 config 作为构建信息
      if (variants.value.length > 0) {
        try {
          const firstDigest = variants.value[0].digest;
          const sub = await client.getManifest(img.name, firstDigest);
          const cfgDigest = sub.manifest.config?.digest;
          if (cfgDigest) {
            const cfg = await client.getConfig(img.name, cfgDigest);
            configInfo.value = cfg;
          }
        } catch (e) {}
      }
    } else {
      // 单 manifest：直接读 config
      const cfgDigest = m.manifest.config?.digest;
      if (cfgDigest) {
        try {
          const cfg = await client.getConfig(img.name, cfgDigest);
          configInfo.value = cfg;
        } catch (e) {}
      }
    }
    configLoading.value = false;
  } catch (err) {
    if (err?.name === 'AbortError' || (err?.message && err.message.includes('aborted'))) {
      errorMsg.value = '操作已中断';
    } else {
      errorMsg.value = err?.message || String(err);
    }
  } finally {
    loading.value = false;
  }
}

async function selectVariant(v) {
  manifest.value = null;
  configInfo.value = null;
  loading.value = true;
  try {
    const client = new OciClient({
      baseUrl: baseUrl.value,
      auth: buildAuth(),
      abortSignal: new AbortController().signal,
    });
    const m = await client.getManifest(selectedImage.value.name, v.digest);
    manifest.value = m.manifest;
    const cfgDigest = m.manifest.config?.digest;
    if (cfgDigest) {
      const cfg = await client.getConfig(selectedImage.value.name, cfgDigest);
      configInfo.value = cfg;
    }
  } catch (err) {
    errorMsg.value = err?.message || String(err);
  } finally {
    loading.value = false;
  }
}

// ===== 新增 Tag（复制 manifest 到新 Tag, 原 Tag 保留）=====
function openAddTag(img) {
  addTagImg.value = img;
  addTag.value = '';
  showAddTag.value = true;
}

async function doAddTag() {
  const img = addTagImg.value;
  const t = addTag.value.trim();
  if (!t || t === img.tag) {
    showAddTag.value = false;
    return;
  }
  showAddTag.value = false;
  errorMsg.value = '';
  successMsg.value = '';
  loading.value = true;
  try {
    const client = new OciClient({
      baseUrl: baseUrl.value,
      auth: buildAuth(),
      abortSignal: new AbortController().signal,
    });
    await client.copyManifest(img.name, img.tag, t);
    // 追加新 Tag 行（project/image 不变，tag 变新 Tag，size/digest 同原行）
    allImages.value.push({
      ...img,
      tag: t,
      ref: `${img.name}:${t}`,
    });
    successMsg.value = `已为 ${img.ref} 新增 Tag ${t}`;
  } catch (err) {
    successMsg.value = '';
    errorMsg.value = err?.message || String(err);
  } finally {
    loading.value = false;
  }
}

// ===== 修改 Tag（复制 manifest 到新 Tag）=====
function openEditTag(img) {
  editTagImg.value = img;
  newTag.value = img.tag;
  showEditTag.value = true;
}

async function doEditTag() {
  const img = editTagImg.value;
  if (!newTag.value || newTag.value === img.tag) {
    showEditTag.value = false;
    return;
  }
  showEditTag.value = false;
  errorMsg.value = '';
  successMsg.value = '';
  loading.value = true;
  try {
    const client = new OciClient({
      baseUrl: baseUrl.value,
      auth: buildAuth(),
      abortSignal: new AbortController().signal,
    });
    await client.copyManifest(img.name, img.tag, newTag.value);
    // 追加新 Tag 行（project/image 不变，tag 变新 Tag，size/digest 同原行）
    allImages.value.push({
      ...img,
      tag: newTag.value,
      ref: `${img.name}:${newTag.value}`,
    });
    successMsg.value = `已新增 Tag ${newTag.value}`;
  } catch (err) {
    successMsg.value = '';
    errorMsg.value = err?.message || String(err);
  } finally {
    loading.value = false;
  }
}

// ===== 删除 Tag =====
function openDeleteTag(img) {
  delTagImg.value = img;
  delTagRef.value = img.ref;
  showDeleteTag.value = true;
}

async function doDeleteTag() {
  const img = delTagImg.value;
  showDeleteTag.value = false;
  errorMsg.value = '';
  successMsg.value = '';
  loading.value = true;
  try {
    const client = new OciClient({
      baseUrl: baseUrl.value,
      auth: buildAuth(),
      abortSignal: new AbortController().signal,
    });
    await client.deleteManifest(img.name, img.tag);
    allImages.value = allImages.value.filter((x) => x.ref !== img.ref);
    if (selectedImage.value && selectedImage.value.ref === img.ref) selectedImage.value = null;
    manifest.value = null;
    successMsg.value = `已删除 Tag ${img.tag}`;
  } catch (err) {
    successMsg.value = '';
    errorMsg.value = err?.message || String(err);
  } finally {
    loading.value = false;
  }
}

// ===== 删除镜像 (整镜像: 删该镜像的全部 Tag) =====
function confirmDeleteGroup(g) {
  deleteGroup.value = g;
  showDeleteGroup.value = true;
}

async function doDeleteGroup() {
  showDeleteGroup.value = false;
  errorMsg.value = '';
  successMsg.value = '';
  loading.value = true;
  const g = deleteGroup.value;
  try {
    const client = new OciClient({
      baseUrl: baseUrl.value,
      auth: buildAuth(),
      abortSignal: new AbortController().signal,
    });
    // 逐个删 Tag (manifest); 单个失败不中断, 最后汇总
    const failed = [];
    for (const e of g.entries) {
      try {
        await client.deleteManifest(e.name, e.tag);
      } catch (err) {
        failed.push(`${e.tag} (${err?.message || err})`);
      }
    }
    // 从列表移除整个镜像
    allImages.value = allImages.value.filter((x) => x.name !== g.name);
    if (selectedImage.value && selectedImage.value.name === g.name) {
      selectedImage.value = null;
      manifest.value = null;
      configInfo.value = null;
    }
    if (failed.length) {
      errorMsg.value = `部分 Tag 删除失败: ${failed.join('; ')}`;
    } else {
      successMsg.value = `已删除 ${g.name}（${g.entries.length} 个 Tag）`;
    }
  } catch (err) {
    successMsg.value = '';
    errorMsg.value = err?.message || String(err);
  } finally {
    loading.value = false;
  }
}
</script>

<style scoped>
/* 复用上传页设计语言 */
.iu { max-width: 1100px; margin: 0 auto; padding: 8px; }
.iu-card {
  background: #fff; border: 1px solid #e5e8ee; border-radius: 12px;
  box-shadow: 0 2px 12px rgba(0,0,0,0.04); overflow: hidden;
  font-family: -apple-system, "PingFang SC", "Microsoft YaHei", "Segoe UI", Arial, sans-serif;
}
.iu-head {
  padding: 16px 20px; border-bottom: 1px solid #eef1f5;
  background: linear-gradient(180deg,#fafbfc,#fff);
}
.iu-title { display: flex; align-items: center; gap: 12px; }
.iu-title-ic { font-size: 28px; }
.iu-title-txt { font-size: 18px; font-weight: 700; color: #1f2933; }
.iu-title-sub { font-size: 12px; color: #8b95a5; margin-top: 2px; }

.iu-body { padding: 18px 20px; display: flex; flex-direction: column; gap: 14px; }
.iu-field { display: flex; flex-direction: column; gap: 6px; }
.iu-label { font-size: 13px; font-weight: 600; color: #425062; }
.iu-input {
  width: 100%; box-sizing: border-box; padding: 8px 10px;
  border: 1px solid #d8dee8; border-radius: 8px; font-size: 14px;
  background: #fff; color: #1f2933;
}
.iu-input:focus { outline: none; border-color: #2d7ff9; box-shadow: 0 0 0 3px rgba(45,127,249,0.12); }
.iu-sub { font-size: 13px; }

.iu-row2 { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.iu-row3 { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.iu-field-tag { flex: 0 0 auto; }

.iu-btn {
  padding: 8px 14px; background: #2d7ff9; color: #fff; border: none; border-radius: 8px;
  font-size: 14px; font-weight: 600; cursor: pointer; transition: background .15s;
}
.iu-btn:hover:not(:disabled) { background: #1e6fe0; }
.iu-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.iu-btn-sm { padding: 6px 12px; font-size: 13px; }
.iu-btn-outline {
  background: #fff; border: 1px solid #d8dee8; color: #425062;
}
.iu-btn-outline:hover:not(:disabled) { border-color: #2d7ff9; color: #2d7ff9; }
.iu-btn-danger { background: #ef4444; }
.iu-btn-danger:hover:not(:disabled) { background: #dc2626; }

/* 筛选提示 */
.iu-filter-hint { font-size: 12px; color: #8b95a5; margin-top: 6px; }

/* 表格 */
.iu-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.iu-table th {
  text-align: left; padding: 10px 12px; border-bottom: 1px solid #eef1f5;
  color: #8b95a5; font-weight: 600; font-size: 12px; text-transform: uppercase; letter-spacing: 0.05em;
}
.iu-table td { padding: 10px 12px; border-bottom: 1px solid #f0f2f5; color: #1f2933; }
.iu-table-row { cursor: pointer; transition: background .15s; }
.iu-table-row:hover { background: #f5f9ff; }
.iu-table-cell { vertical-align: top; }
.iu-table-repo { font-weight: 600; color: #2d7ff9; }
.iu-table-tag { font-weight: 600; color: #1f2933; }
.iu-table-digest { font-family: "SF Mono", Consolas, monospace; font-size: 11px; color: #6b7280; }
.iu-table-arch { font-family: "SF Mono", Consolas, monospace; font-size: 11px; color: #6b7280; }

.iu-table-compact td { padding: 6px 10px; font-size: 12px; }

/* 空状态 */
.iu-empty { color: #8b95a5; font-size: 13px; padding: 20px; text-align: center; }

/* 详情面板 */
.iu-detail { margin-top: 16px; border: 1px solid #eef1f5; border-radius: 10px; overflow: hidden; background: #fafbfc; }
.iu-detail-header {
  display: flex; justify-content: space-between; align-items: center;
  padding: 12px 16px; border-bottom: 1px solid #eef1f5;
}
.iu-detail-title { font-size: 15px; font-weight: 700; color: #1f2933; }
.iu-detail-sub { font-size: 12px; color: #8b95a5; font-family: "SF Mono", Consolas, monospace; }
.iu-detail-actions { display: flex; gap: 8px; }

/* Manifest 详情 */
.iu-manifest { display: flex; flex-direction: column; gap: 14px; margin-top: 12px; }
.iu-manifest-section { border: 1px solid #eef1f5; border-radius: 10px; overflow: hidden; }
.iu-section-title {
  padding: 10px 14px; background: #f0f2f5; border-bottom: 1px solid #eef1f5;
  font-size: 13px; font-weight: 700; color: #425062; display: flex; align-items: center; gap: 8px;
}
.iu-json {
  margin: 0; padding: 14px; background: #f8fafc; font-family: "SF Mono", Consolas, monospace;
  font-size: 12px; color: #1f2933; overflow-x: auto; white-space: pre-wrap; word-break: break-all;
}

/* 结果提示 */
.iu-result { margin-top: 8px; padding: 10px 14px; border-radius: 10px; font-size: 14px; line-height: 1.6; word-break: break-all; }
.iu-error { background: #fdecec; border: 1px solid #f2caca; color: #c53030; }
.iu-success { background: #edf7f0; border: 1px solid #c3e2cd; color: #276749; }

/* 删除确认弹窗 */
.iu-modal { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center;
  background: rgba(0,0,0,0.45); z-index: 50; backdrop-filter: blur(2px); }
.iu-modal-content {
  background: #fff; border-radius: 12px; box-shadow: 0 10px 40px rgba(0,0,0,0.2);
  width: min(460px, 90vw); padding: 24px; animation: fadeIn .2s ease;
}
@keyframes fadeIn { from { opacity: 0; transform: translateY(-8px); } to { opacity: 1; transform: none; } }
.iu-modal-title { font-size: 16px; font-weight: 700; color: #1f2933; margin-bottom: 10px; }
.iu-modal-body { color: #425062; line-height: 1.6; margin-bottom: 20px; }
.iu-modal-actions { display: flex; gap: 10px; justify-content: flex-end; }

/* 加载占位 */
.iu-detail-url {
  font-size: 12px; color: #6b7280; margin-top: 4px; font-family: 'SF Mono', Consolas, monospace; word-break: break-all;
}
.iu-view-loading { opacity: 0.6; pointer-events: none; }

/* 美化：筛选卡片 */
.iu-scan-card {
  background: #f8fafc; border: 1px solid #eef1f5; border-radius: 10px;
  padding: 14px 16px; margin-bottom: 12px;
}
/* 美化：表格卡片 */
.iu-table-card {
  background: #fff; border: 1px solid #eef1f5; border-radius: 10px;
  box-shadow: 0 1px 3px rgba(0,0,0,0.04); overflow: hidden; margin-top: 8px;
}
.iu-table-card .iu-table th {
  background: #f5f7fa; color: #8b95a5; font-weight: 700; font-size: 11px;
  text-transform: uppercase; letter-spacing: 0.06em; padding: 10px 12px; border-bottom: none;
}
.iu-table-card .iu-table td {
  border-bottom: 1px solid #f0f2f5; padding: 10px 12px;
}
.iu-table-card .iu-table-row:hover { background: #fbfdff; }
.iu-table-actions {
  display: flex; gap: 6px;
}

/* Tag chips (同一镜像多 Tag 合一行) */
.iu-tag-chips { display: flex; flex-wrap: wrap; gap: 4px; }
.iu-tag-chip {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 2px 8px; border: 1px solid #d8dee8; border-radius: 10px;
  font-size: 12px; font-weight: 600; color: #1f2933; background: #fff; cursor: pointer;
  transition: border-color .15s, color .15s;
}
.iu-tag-chip:hover { border-color: #2d7ff9; color: #2d7ff9; }
.iu-tag-chip.active { border-color: #2d7ff9; color: #2d7ff9; background: #f5f9ff; }
.iu-tag-chip-x {
  display: inline-flex; align-items: center; justify-content: center;
  width: 14px; height: 14px; border-radius: 50%; font-size: 11px; line-height: 1; color: #8b95a5;
}
.iu-tag-chip-x:hover { background: #fdecec; color: #c53030; }

/* 磁盘用量卡片 */
.iu-usage {
  background: #f8fafc; border: 1px solid #eef1f5; border-radius: 10px;
  padding: 12px 16px; margin-bottom: 12px;
}
.iu-usage-total { font-size: 13px; color: #425062; margin-bottom: 8px; }
.iu-usage-total b { color: #1f2933; font-size: 15px; }
.iu-usage-projects { display: flex; flex-wrap: wrap; gap: 6px; }
.iu-usage-chip {
  padding: 3px 10px; background: #fff; border: 1px solid #e5e8ee; border-radius: 12px;
  font-size: 12px; color: #425062;
}
.iu-usage-chip b { color: #1f2933; }
.iu-usage-note { font-size: 11px; color: #8b95a5; margin-top: 8px; display: flex; align-items: center; gap: 8px; }

/* 分页 */
.iu-pager {
  display: flex; justify-content: space-between; align-items: center; gap: 10px;
  margin-top: 10px; flex-wrap: wrap;
}
.iu-pager-info { font-size: 12px; color: #8b95a5; }
.iu-pager-right { display: flex; align-items: center; gap: 8px; }
.iu-pager-size { width: auto; padding: 5px 8px; font-size: 13px; }
</style>