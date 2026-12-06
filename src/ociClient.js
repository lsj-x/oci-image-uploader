/**
 * ociClient.js — 纯前端浏览器直传 docker-archive tar 到 OCI registry(zot)。
 * 经 nginx 反代访问 zot 的 /v2/ 地址。分块上传、内存恒定、HEAD 跳过已传层、digest 校验。
 * 用法:
 *   const c = new OciClient({ baseUrl: 'https://host/v2', token: 'xxx' });
 *   await c.uploadImage(file, { project: 'proj', image: 'img', tag: 'v1' }, onProgress);
 */

// Raw-layer size at/under which the streaming path buffers the *compressed*
// output so it can HEAD-check / cross-repo mount-check the registry and skip
// re-uploading existing blobs (re-upload cache). Compressed size is always
// <= raw, so this bounds the buffered Blob.
// 2GB (was 1GB): 用户要求 — 单层 >2GB 才边解压边传 (流式, 内存恒定); <=2GB 可整层
// 缓冲压缩后上传 (小/中层不再为省内存而牺牲并行).
// 2GB 缓冲时峰值约 512MB (compressed) + worker 内 raw, 可控; 超过 2GB 直接流式.
const LAYER_BUFFER_LIMIT = 2 * 1024 * 1024 * 1024;

// .tar.gz 流式路径流水线: 原始层 <= 此大小的 docker 层缓冲进内存, 交给 Worker 池并行压缩;
// 更大的层维持串行流式 (边压边传, 内存有界)。
// 2GB (was 384MB): 用户要求 — 单层 >2GB 才走串行流式 ("边解压边传"); <=2GB 走并行缓冲
// 压缩路径 (Worker 池并行 gzip + 并行上传). 384MB 之前为省内存把中层也流了, 牺牲了并行.
const PIPELINE_BUFFER_LIMIT = 2 * 1024 * 1024 * 1024;
// 流水线在途上限 (按原始层大小计): 限制峰值内存
// (worker 内 raw+compressed + 待传压缩 blob, 实际峰值约 2.8 倍该值)。
// 2GB (was 384MB): 随 PIPELINE_BUFFER_LIMIT 一起提到 2GB (用户要求: <=2GB 层可缓冲并行);
// 在途上限保持 <= PIPELINE_BUFFER_LIMIT, 避免大层绕过 waitSlot.
// 2GB 在途 ≈ 5.6GB 实际峰值, 仅在单个/少数层进入此状态; 更大层直接流式.
// 想更并行就调大 (更吃内存, 可能卡)。
const PIPELINE_MAX_INFLIGHT_BYTES = 2 * 1024 * 1024 * 1024;

// 宏任务让出 (yield to event loop) 且不受隐藏/被遮挡标签页的定时器钳制影响。
// 背景: 大量分块拷贝之间需要 await 让出, 否则一次 8GB 层的拷贝会把主线程占满。
// 但 Chrome 对隐藏/被遮挡的标签页会把 setTimeout(0) 钳制到 >=1s, 导致 23 个分块
// 变成 23s (用户切到别的标签页上传就会这样)。MessageChannel 的 message 是普通
// 宏任务而非定时器, 不受该钳制, 同时仍能让出事件循环给渲染/网络回调。
const _yieldWaiters = [];
let _yieldPort = null;
function _yieldToEventLoop() {
  if (typeof MessageChannel === 'undefined') return new Promise((r) => setTimeout(r, 0));
  if (!_yieldPort) {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => { const r = _yieldWaiters.shift(); if (r) r(); };
    _yieldPort = ch.port2;
  }
  return new Promise((resolve) => { _yieldWaiters.push(resolve); _yieldPort.postMessage(0); });
}

// ---------- 全库复用: digest -> 源 repo 表 (会话级缓存) ----------
// 扫全库代价高 (请求数 = repo 数 + tag 数), 结果缓存到模块级:
// 同一页面会话内, 第一次勾选"全库复用"的上传执行扫描, 之后的上传直接复用。
let _digestRepoMap = null;        // Map<digest, repo>
let _digestRepoMapPromise = null; // single-flight: 并发调用共享同一次扫描

export class OciClient {
  /**
   * @param {string} baseUrl - registry base, e.g. http://host:8080/v2
   * @param {string} [token] - bearer token (legacy; use `auth` for new code)
   * @param {{type?:'basic'|'bearer', user?:string, pass?:string, token?:string}} [auth] - auth config
   */
  constructor({ baseUrl, token = '', auth = {}, chunkSize = 4 * 1024 * 1024, maxRetries = 3, parallelism = 1, compressWorkers, uploadConcurrency, abortSignal = null, fullLibReuse = false } = {}) {
    if (!baseUrl) throw new Error('baseUrl is required');
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    // Normalize auth: prefer `auth` object, fall back to legacy `token` (bearer).
    const a = auth && auth.type ? auth : (token ? { type: 'bearer', token } : {});
    if (a.type === 'basic' && (a.user || a.pass)) {
      // Basic: Authorization: Basic base64(user:pass) - Buffer(node) or btoa(browser).
      const raw = a.user + ':' + (a.pass || '');
      const b64 = (typeof Buffer !== 'undefined') ? Buffer.from(raw).toString('base64') : btoa(raw);
      this._basic = raw;
      this._authHeader = 'Basic ' + b64;
    } else if (a.type === 'bearer' && a.token) {
      // Bearer: Authorization: Bearer <token>
      this._authHeader = 'Bearer ' + a.token;
    } else {
      this._authHeader = null; // anonymous
    }
    this.token = a.token || token; // keep legacy field for back-compat
    this.chunkSize = chunkSize;
    this.maxRetries = maxRetries;
    this.parallelism = Math.max(1, parallelism | 0); // legacy single knob (used as default for both)
    // Two independent knobs:
    //   compressWorkers = how many CPU cores run gzip+sha256 in parallel (Web Workers)
    //   uploadConcurrency = how many layer uploads (fetch) run in parallel (network/内存)
    // If unspecified, both fall back to parallelism.
    this.compressWorkers = Math.max(1, (compressWorkers | 0) || this.parallelism);
    this.uploadConcurrency = Math.max(1, (uploadConcurrency | 0) || this.parallelism);
    this._blobCache = new Map();
    this._mountMissCache = new Set(); // 会话级: "repo|digest" 探测过且失败的 mount 候选, 不重复发请求
    this.fullLibReuse = !!fullLibReuse; // 全库复用: 扫全库建 digest->repo 表, 跨镜像名复用层
    this._workers = null;       // lazy worker pool (multi-core compression)
    this._workerQueue = [];      // pending jobs when all workers busy
    this._workerCount = 0;
    // Abort controller for graceful abort (network interrupt / close page / abort button)
    this.abortSignal = abortSignal;
    // 中止时立即终止压缩 worker 池并 reject 所有在途压缩任务, 让取消"秒停"
    // (worker 压缩本身不可中断, 只能 terminate; 每个上传用独立 OciClient, 终止后不复用)
    if (abortSignal) {
      const onAbort = () => this._abortWorkers();
      if (abortSignal.aborted) this._abortWorkers();
      else abortSignal.addEventListener('abort', onAbort, { once: true });
    }
  }

  /**
   * Lightweight preview probe: walk tar headers only (512 B each) and seek over
   * entry data using the size in each header. Cost is O(number of entries), not
   * O(file size), so a 100 GB docker-archive is as cheap as a 100 MB one. This
   * also finds manifest.json when it sits at the end of the archive (normal for
   * `docker save`), which a head-only scan cannot.
   */
  async probe(file) {
    const totalBytes = file.size || 0;
    const head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
    const isGzip = head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b;
    if (isGzip) return this._probeGzip(file, totalBytes);
    return this._probePlainTar(file, totalBytes);
  }

  async _probePlainTar(file, totalBytes) {
    const entries = await this._scanTarEntries(file);
    const names = entries.map((e) => e.name);
    const hasManifestJson = names.includes('manifest.json');
    const hasOciLayout = names.includes('oci-layout');
    const hasIndexJson = names.includes('index.json');
    const hasBlobs = names.some((n) => n.startsWith('blobs/'));
    const isOci = (hasOciLayout && hasIndexJson) || (hasBlobs && !hasManifestJson);
    const isDockerArchive = hasManifestJson && !isOci;

    let layerCount = 0;
    if (isDockerArchive) {
      layerCount = await this._probeDockerLayers(file, entries);
    } else if (isOci) {
      layerCount = await this._probeOciLayers(file, entries);
    }
    return {
      layerCount,
      totalBytes,
      needsCompress: isDockerArchive, // docker layers are raw tar -> need gzip
      format: isOci ? 'oci' : (isDockerArchive ? 'docker-archive' : 'unknown'),
      isGzip: false,
    };
  }

  /** gzip can't be seeked, so only a bounded head is decompressed. Still return
   *  a usable preview (format 'tar.gz') so the card shows for .tar.gz files. */
  async _probeGzip(file, totalBytes) {
    let headBytes = null;
    let entries = [];
    try {
      headBytes = await this._decompressHead(file, 8 * 1024 * 1024);
      entries = this._scanTarBytes(headBytes);
    } catch { /* ignore */ }
    const names = entries.map((e) => e.name);
    const hasManifestJson = names.includes('manifest.json');
    const hasBlobs = names.some((n) => n.startsWith('blobs/'));
    const isDockerArchive = hasManifestJson;
    const isOci = hasBlobs && !hasManifestJson;
    let layerCount = 0;
    if (isDockerArchive && headBytes) {
      layerCount = this._countDockerLayersInBytes(entries, headBytes);
    } else if (isOci) {
      layerCount = names.filter((n) => n.startsWith('blobs/')).length;
    }
    return {
      layerCount,
      totalBytes,
      needsCompress: isDockerArchive,
      format: isDockerArchive ? 'docker-archive (gzip)' : (isOci ? 'oci (gzip)' : 'tar.gz'),
      isGzip: true,
    };
  }

  /** Walk a tar by reading only 512-byte headers and seeking over entry data.
   *  Handles GNU base-256 sizes (used by layers > ~8 GB) and stops at the
   *  two-zero-block end-of-archive marker. Returns [{name, offset, size}]. */
  async _scanTarEntries(file, maxEntries = 20000) {
    const entries = [];
    const decoder = new TextDecoder('utf-8');
    const size = file.size || 0;
    let offset = 0;
    let zeroRun = 0;
    while (offset + 512 <= size && entries.length < maxEntries) {
      const header = new Uint8Array(await file.slice(offset, offset + 512).arrayBuffer());
      if (header.length < 512) break;
      if (this._isZeroBlock(header)) {
        zeroRun += 1;
        offset += 512;
        if (zeroRun >= 2) break; // end-of-archive
        continue;
      }
      zeroRun = 0;
      const name = this._parseTarString(decoder, header, 0, 100);
      const prefix = this._parseTarString(decoder, header, 345, 155);
      const fullName = (prefix ? prefix + '/' : '') + name;
      const fileSize = this._parseTarSizeFromHeader(header);
      const typeFlag = String.fromCharCode(header[156] || 48);
      if (fullName && typeFlag !== '5') {
        entries.push({ name: fullName.replace(/^\.\//, ''), offset: offset + 512, size: fileSize });
      }
      if (!Number.isFinite(fileSize) || fileSize < 0) break;
      offset += 512 + Math.ceil(fileSize / 512) * 512;
    }
    return entries;
  }

  /** Same as _scanTarEntries but over an in-memory buffer (bounded gzip head). */
  _scanTarBytes(bytes, maxEntries = 20000) {
    const entries = [];
    const decoder = new TextDecoder('utf-8');
    let off = 0;
    let zeroRun = 0;
    while (off + 512 <= bytes.length && entries.length < maxEntries) {
      const h = bytes.subarray(off, off + 512);
      if (this._isZeroBlock(h)) {
        zeroRun += 1;
        off += 512;
        if (zeroRun >= 2) break;
        continue;
      }
      zeroRun = 0;
      const name = this._parseTarString(decoder, h, 0, 100);
      const prefix = this._parseTarString(decoder, h, 345, 155);
      const fullName = (prefix ? prefix + '/' : '') + name;
      const fileSize = this._parseTarSizeFromHeader(h);
      const typeFlag = String.fromCharCode(h[156] || 48);
      if (fullName && typeFlag !== '5') {
        entries.push({ name: fullName.replace(/^\.\//, ''), offset: off + 512, size: fileSize });
      }
      if (!Number.isFinite(fileSize) || fileSize < 0) break;
      off += 512 + Math.ceil(fileSize / 512) * 512;
    }
    return entries;
  }

  /** Parse the 12-byte size field of a tar header. Handles POSIX octal and
   *  GNU base-256 (high bit of the first byte set), required for >8 GB layers. */
  _parseTarSizeFromHeader(h) {
    if (h[124] & 0x80) {
      let n = h[124] & 0x7f;
      for (let i = 125; i < 136; i++) n = n * 256 + h[i];
      return n;
    }
    let s = '';
    for (let i = 124; i < 136; i++) {
      const b = h[i];
      if (b === 0 || b === 0x20) break;
      s += String.fromCharCode(b);
    }
    const n = parseInt(s, 8);
    return Number.isFinite(n) ? n : 0;
  }

  async _probeDockerLayers(file, entries) {
    const m = entries.find((e) => e.name === 'manifest.json');
    if (!m) return 0;
    try {
      const json = JSON.parse(await this._readEntryTextLimited(file, m));
      const arr = Array.isArray(json) ? json : [json];
      const first = arr.find((x) => x && Array.isArray(x.Layers || x.layers)) || arr[0] || {};
      const layers = first.Layers || first.layers;
      return Array.isArray(layers) ? layers.length : 0;
    } catch { return 0; }
  }

  _countDockerLayersInBytes(entries, bytes) {
    const m = entries.find((e) => e.name === 'manifest.json');
    if (!m) return 0;
    try {
      const content = bytes.subarray(m.offset, m.offset + Math.min(m.size || 0, 16 * 1024 * 1024));
      const json = JSON.parse(new TextDecoder('utf-8').decode(content));
      const arr = Array.isArray(json) ? json : [json];
      const first = arr.find((x) => x && Array.isArray(x.Layers || x.layers)) || arr[0] || {};
      const layers = first.Layers || first.layers;
      return Array.isArray(layers) ? layers.length : 0;
    } catch { return 0; }
  }

  async _probeOciLayers(file, entries) {
    const blobCount = entries.filter((e) => e.name.startsWith('blobs/')).length;
    try {
      const idxEntry = entries.find((e) => e.name === 'index.json');
      if (!idxEntry) return blobCount;
      const idx = JSON.parse(await this._readEntryTextLimited(file, idxEntry));
      const chosen = (idx.manifests || [])[0];
      if (!chosen || !chosen.digest) return blobCount;
      let mEntry = this._findOciEntry(entries, chosen.digest);
      if (!mEntry) return blobCount;
      let m = JSON.parse(await this._readEntryTextLimited(file, mEntry));
      if (Array.isArray(m.manifests) && !m.config) {
        const sub = m.manifests[0];
        const subEntry = sub && sub.digest ? this._findOciEntry(entries, sub.digest) : null;
        if (subEntry) m = JSON.parse(await this._readEntryTextLimited(file, subEntry));
      }
      return Array.isArray(m.layers) ? m.layers.length : blobCount;
    } catch {
      return blobCount;
    }
  }

  _findOciEntry(entries, digest) {
    const s = String(digest);
    const hex = s.includes(':') ? s.slice(s.indexOf(':') + 1) : s;
    return entries.find((e) => e.name === `blobs/sha256/${hex}`) ||
      entries.find((e) => e.name === hex) ||
      entries.find((e) => e.name === `blobs/${s}`) || null;
  }

  async _readEntryTextLimited(file, entry, limit = 16 * 1024 * 1024) {
    const n = Math.max(0, Math.min(entry.size || 0, limit));
    const buf = await file.slice(entry.offset, entry.offset + n).arrayBuffer();
    return new TextDecoder('utf-8').decode(buf);
  }

  /** Decompress only the first `targetBytes` of an outer-gzipped file (streaming, low memory). */
  async _decompressHead(file, targetBytes) {
    if (typeof DecompressionStream === 'undefined') {
      return new Uint8Array(await file.slice(0, targetBytes).arrayBuffer());
    }
    const out = [];
    let total = 0;
    const reader = file.slice(0, targetBytes * 4).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
    while (total < targetBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      out.push(value);
      total += value.byteLength;
      if (total > targetBytes) {
        // keep first targetBytes
        const acc = new Uint8Array(targetBytes);
        let o = 0; for (const c of out) { const take = Math.min(c.byteLength, targetBytes - o); acc.set(c.subarray(0, take), o); o += take; if (o >= targetBytes) break; }
        return acc;
      }
    }
    const acc = new Uint8Array(total);
    let o = 0; for (const c of out) { acc.set(c, o); o += c.byteLength; }
    return acc;
  }

  /**
   * Upload a docker-archive tar directly from the browser to an OCI registry.
   * @param {File|Blob} file - docker-archive tar (output of `docker save`)
   * @param {{project: string, image: string, tag?: string, mountFrom?: string[]}} ref
   * @param {(p: {layerIndex:number,totalLayers:number,layerBytes:number,totalBytes:number,phase:string})=>void} [onProgress]
   * @returns {Promise<{digest: string, tag: string, configDigest: string, layers: {digest:string,size:number}[]}>}
   */
  async uploadImage(file, { project, image, tag = 'latest', mountFrom }, onProgress = () => {}) {
    const uploadStartTs = Date.now();
    // 全库复用: 先建"层 digest -> 源 repo"表 (会话级缓存, 只扫一次)。
    // 扫描失败 (如 registry 不支持 _catalog) -> 降级为无全库复用, 不阻塞上传。
    if (this.fullLibReuse) {
      onProgress({ layerIndex: 0, totalLayers: 0, layerBytes: 0, totalBytes: 0, phase: 'libscan' });
      try {
        await this._ensureDigestRepoMap((p) => onProgress({ layerIndex: 0, totalLayers: 0, layerBytes: 0, totalBytes: 0, phase: 'libscan', libScan: p }));
      } catch (err) {
        console.warn('[fullLibReuse] 全库扫描失败, 降级为无全库复用:', err?.message || err);
      }
    }
    // Resolve cross-repo mount candidates ONCE: same image-name repos across all
    // namespaces (auto, from _catalog) + user-specified repos. Downstream only
    // ever sees a plain array.
    const name0 = this._repoName(project, image);
    const mountCandidates = await this._resolveMountCandidates(name0, image, mountFrom);
    // Outer gzip (`.tar.gz`): stream-decompress and upload layer-by-layer without
    // ever materializing the decompressed tar in memory. Plain tar keeps the
    // existing random-access path (fast index + parallel layer workers).
    if (typeof DecompressionStream !== 'undefined' && typeof CompressionStream !== 'undefined' && await this._isGzipFile(file)) {
      return this._uploadGzipStreaming(file, { project, image, tag, mountFrom: mountCandidates }, onProgress);
    }
    // 0) Transparently unwrap an outer gzip layer (e.g. `docker save | gzip`).
    const src = await this._unwrapGzip(file);
    const name = this._repoName(project, image);
    const totalBytes = file.size || 0;

    // 1) Index the (now plain) tar so we can locate entries by name.
    const index = await this._indexTar(src);

    // 2) Auto-detect format: docker-archive (manifest.json) vs OCI layout (index.json + oci-layout).
    const kind = await this._detectFormat(src, index);
    let configName, layerNames, resolvedTag;
    if (kind === 'docker') {
      const manifestEntry = index.get('manifest.json');
      if (!manifestEntry) throw new Error('Invalid docker-archive: manifest.json not found');
      const manifestList = JSON.parse(await this._readEntryText(src, manifestEntry));
      const dockerManifest = Array.isArray(manifestList)
        ? (manifestList.find((m) => m && (m.Config || m.Layers)) || manifestList[0])
        : manifestList;
      if (!dockerManifest || !dockerManifest.Config || !Array.isArray(dockerManifest.Layers)) {
        throw new Error('Invalid docker-archive: missing Config or Layers in manifest.json');
      }
      configName = dockerManifest.Config;
      layerNames = dockerManifest.Layers;
      resolvedTag = tag ||
        (Array.isArray(dockerManifest.RepoTags) && dockerManifest.RepoTags[0]
          ? String(dockerManifest.RepoTags[0]).split(':').pop() : 'latest');
    } else { // OCI layout: index.json -> manifest -> config + layers (blobs referenced by digest)
      this._normalizeOciKeys(index); // make blobs/sha256/<hex> lookups work by digest
      const idxEntry = index.get('index.json');
      if (!idxEntry) throw new Error('Invalid OCI layout: index.json not found');
      const idx = JSON.parse(await this._readEntryText(src, idxEntry));
      const chosen = (idx.manifests || [])[0];
      if (!chosen) throw new Error('Invalid OCI layout: no manifest in index.json');
      // manifest blob: look up by digest (sha256:<hex>) which _normalizeOciKeys mapped to blobs/sha256/<hex>.
      let mEntry = chosen.digest ? index.get(chosen.digest) : null;
      if (!mEntry) mEntry = index.get('manifest.json');
      if (!mEntry) throw new Error(`Invalid OCI layout: manifest blob ${chosen.digest} not found`);
      let ociManifest = JSON.parse(await this._readEntryText(src, mEntry));
      // If this is a manifest LIST (multi-arch), pick the first real image manifest.
      if (Array.isArray(ociManifest.manifests) && !ociManifest.config) {
        const sub = (ociManifest.manifests || [])[0];
        if (!sub) throw new Error('Invalid OCI manifest list: empty');
        const subEntry = index.get(sub.digest);
        if (!subEntry) throw new Error(`Invalid OCI manifest list: sub-manifest ${sub.digest} not found`);
        ociManifest = JSON.parse(await this._readEntryText(src, subEntry));
      }
      if (!ociManifest.config || !Array.isArray(ociManifest.layers)) {
        throw new Error('Invalid OCI layout: missing config or layers in manifest');
      }
      configName = ociManifest.config.digest; // sha256:<hex>; entry key is the hex
      layerNames = ociManifest.layers.map((l) => l.digest);
      resolvedTag = tag ||
        (chosen.annotations && chosen.annotations['org.opencontainers.image.ref.name']) || 'latest';
      // OCI tar stores blobs under their digest-hex path; normalize keys to hex.
      this._normalizeOciKeys(index);
    }

    // 3) Read config blob, compute digest, upload if missing.
    const configEntry = index.get(configName) || index.get(this._hexOf(configName));
    if (!configEntry) throw new Error(`Invalid archive: config blob ${configName} not found`);
    const configBytes = await this._readEntryBytes(src, configEntry);
    const configDigest = `sha256:${await this._sha256Hex(configBytes)}`;
    onProgress({ layerIndex: 0, totalLayers: layerNames.length, layerBytes: 0, totalBytes, phase: 'config' });
    await this._ensureBlob(name, configDigest, configBytes);

    // 4) Ensure each layer blob with a bounded-concurrency pool (N layers in parallel).
    //    - docker layers: stream-gzip raw layer (skip if already compressed)
    //    - OCI layers: upload the already-compressed blob as-is
    //    Concurrency overlaps network I/O; layers are independent so order is preserved by index.
    const layers = new Array(layerNames.length);
    const layerStates = new Array(layerNames.length).fill(null); // #4: 各层状态 (done/skipped/failed/pending)
    const P = this.uploadConcurrency;
    let next = 0;
    async function worker() {
      while (true) {
        const idx = next++;
        if (idx >= layerNames.length) return;
        const layerName = layerNames[idx];
        layerStates[idx] = { digest: '', status: 'pending', bytes: 0, size: 0, startedAt: Date.now() };
        // 包装 onProgress: 每层 bytes 更新进 layerStates[idx] (docker push 式每层独立进度)
        const layerProgress = (p) => {
          if (p && p.digest) layerStates[idx].digest = p.digest; // digest 已知即显示 (OCI 层 manifest 里就有)
          if (p && p.layerBytes != null) { layerStates[idx].bytes = p.layerBytes; layerStates[idx].status = (p.phase === 'compressing') ? 'compressing' : 'uploading'; }
          if (p && p.layerSize) layerStates[idx].size = p.layerSize;
          if (p && p.phase === 'uploaded') { layerStates[idx].status = 'done'; layerStates[idx].bytes = layerStates[idx].size; }
          if (p && p.phase === 'retrying') layerStates[idx].status = 'retrying';
          onProgress({ layerIndex: idx + 1, totalLayers: layerNames.length, layerBytes: p?.layerBytes ?? 0, totalBytes, phase: p?.phase, layerStates });
        };
        onProgress({ layerIndex: idx + 1, totalLayers: layerNames.length, layerBytes: 0, totalBytes, phase: 'uploading', layerStates });
        // 重试 3 次 (指数退避), 单层失败不断整个上传 (断点续传: 成功层缓存 digest, 重传跳过)
        const layerStartTs = Date.now();
        let attempt = 0;
        while (true) {
          try {
            layers[idx] = await this._ensureLayerBlob(name, kind, layerName, src, index, layerProgress, idx, layerNames.length, mountCandidates);
            layerStates[idx] = { digest: layers[idx].digest, status: this._uiLayerStatus(layers[idx].status), bytes: layers[idx].size, size: layers[idx].size, elapsedMs: Date.now() - layerStartTs, startedAt: layerStartTs };
            onProgress({ layerIndex: idx + 1, totalLayers: layerNames.length, layerBytes: layers[idx].size, totalBytes, phase: 'uploaded', layerStates });
            break;
          } catch (err) {
            attempt++;
            if (attempt >= 3) {
              layerStates[idx] = { ...layerStates[idx], status: 'failed', error: err?.message || String(err) };
              onProgress({ layerIndex: idx + 1, totalLayers: layerNames.length, layerBytes: layerStates[idx].bytes || 0, totalBytes, phase: 'failed', layerStates });
              throw err;
            }
            const delay = 1000 * Math.pow(2, attempt - 1); // 1s, 2s
            layerStates[idx] = { ...layerStates[idx], status: 'retrying' };
            onProgress({ layerIndex: idx + 1, totalLayers: layerNames.length, layerBytes: layerStates[idx].bytes || 0, totalBytes, phase: 'retrying', retry: attempt, layerStates });
            await new Promise(r => setTimeout(r, delay));
          }
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(P, layerNames.length) }, () => worker.call(this)));

    // 5) Build and push the image manifest + tag (media type follows source format).
    const isOci = kind === 'oci';
    const manifest = {
      schemaVersion: 2,
      mediaType: isOci ? 'application/vnd.oci.image.manifest.v1+json' : 'application/vnd.docker.distribution.manifest.v2+json',
      config: {
        mediaType: isOci ? 'application/vnd.oci.image.config.v1+json' : 'application/vnd.docker.container.image.v1+json',
        digest: configDigest,
        size: configBytes.byteLength,
      },
      // 只保留 manifest 规范字段 (mediaType/digest/size), 去掉内部 status 字段
      layers: layers.map((l) => ({ mediaType: l.mediaType, digest: l.digest, size: l.size })),
    };
    const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
    const manifestDigest = `sha256:${await this._sha256Hex(manifestBytes)}`;
    onProgress({ layerIndex: layerNames.length, totalLayers: layerNames.length, layerBytes: 0, totalBytes, phase: 'manifest', done: true, elapsedMs: Date.now() - uploadStartTs });
    await this._putManifest(name, resolvedTag, manifestBytes);

    return { manifestDigest, tag: resolvedTag, elapsedMs: Date.now() - uploadStartTs };
  }

  /** If the file is itself gzip-wrapped (e.g. `docker save | gzip`), decompress the outer layer
   *  to a plain tar first. Returns the Blob to index. Handles both plain tar and tar.gz. */
  async _unwrapGzip(file) {
    const head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
    if (!(head[0] === 0x1f && head[1] === 0x8b)) return file;
    const out = await new Response(file.stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    return new Blob([out], { type: 'application/x-tar' });
  }

  /** True if the file starts with the gzip magic (1f 8b). */
  async _isGzipFile(file) {
    const head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
    return head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b;
  }

  /**
   * Streaming upload for outer-gzipped archives (`.tar.gz`).
   *
   * A gzip stream cannot be seeked, so the tar is read sequentially twice:
   *   1) scan headers + capture small JSON metadata (manifest.json / index.json /
   *      config / oci-layout) to decide what to upload;
   *   2) stream every required layer straight into the registry
   *      (decompress -> [compress] -> SHA-256 -> PATCH), discarding the rest.
   *
   * Memory stays bounded by chunk size; the decompressed tar is never kept whole.
   * Cost is two decompressions (native, fast) instead of one + a full in-memory copy.
   */
  async _uploadGzipStreaming(file, { project, image, tag = 'latest', mountFrom }, onProgress = () => {}) {
    const name = this._repoName(project, image);
    const totalBytes = file.size || 0;
    const uploadStartTs = Date.now();

    onProgress({ layerIndex: 0, totalLayers: 0, layerBytes: 0, totalBytes, phase: 'scanning' });

    // ---- pass 1: metadata (headers + small JSON payloads) ----
    // 扫描进度 (后台 Worker) 转发给 UI: 已扫条目数 + 已读取字节数
    const meta = await this._scanGzipMetadata(file, (p) => {
      onProgress({ layerIndex: 0, totalLayers: 0, layerBytes: 0, totalBytes, phase: 'scanning', scanEntries: p.entries, scanDecompressed: p.decompressed });
    });
    // 扫描完成: 镜像包总大小 (解压后 tar 字节数) 固定下来, 供 UI 在上传阶段持续显示
    const _t0 = performance.now();
    const scanTotal = meta.totalDecompressed || 0;
    const scanEntryCount = meta.count ?? (meta.entries ? meta.entries.length : 0);
    onProgress({ layerIndex: 0, totalLayers: 0, layerBytes: 0, totalBytes, phase: 'scanning', scanEntries: scanEntryCount, scanDecompressed: scanTotal, scanTotal });
    const _t1 = performance.now();
    const plan = this._resolveStreamingPlan(meta, tag);
    const _t2 = performance.now();

    const configBytes = meta.raw.get(plan.configEntryName);
    if (!configBytes) throw new Error(`Invalid archive: config blob ${plan.configEntryName} not found`);
    const configDigest = `sha256:${await this._sha256Hex(configBytes)}`;
    const _t3 = performance.now();
    // plan 已解析完, meta.raw 里其余捕获 (manifest.json / 各层 <id>/json 等) 不再需要,
    // 立即释放 (大镜像可能有上万个层 json, 几十 MB)。
    meta.raw.clear();

    // ---- config blob ----
    onProgress({ layerIndex: 0, totalLayers: plan.layers.length, layerBytes: 0, totalBytes, phase: 'config' });
    await this._ensureBlob(name, configDigest, configBytes);
    const _t4 = performance.now();
    console.log('[timing] scanReport', Math.round(_t1-_t0), 'plan', Math.round(_t2-_t1), 'configHash', Math.round(_t3-_t2), 'configUpload', Math.round(_t4-_t3), '| total', Math.round(_t4-_t0));

    // ---- pass 2: stream each layer as it appears in the tar ----
    // 流水线: 小 docker 原始层 (<= PIPELINE_BUFFER_LIMIT) 缓冲进内存 -> Worker 池并行压缩
    // (compressWorkers 核) -> 并行上传 (uploadConcurrency); 大层 / OCI 层 (已知 digest)
    // 维持串行流式路径 (先 HEAD/mount 检查, 再流式, 内存有界)。
    const layerStates = new Array(plan.layers.length).fill(null);
    const entryToIndex = new Map();
    plan.layers.forEach((l, i) => entryToIndex.set(l.entryName, i));
    const doneByEntry = new Map();

    // 在途控制: 按原始层大小限总字节 (峰值内存有界), 上传阶段再受 uploadConcurrency 限制
    const uploadSem = new _Semaphore(this.uploadConcurrency);
    const pipelineJobs = new Map(); // entryName -> { p, size, done } (不删条目, post-walk 要遍历收集结果)
    let inFlightBytes = 0;
    // 在途内存 (供 UI 显示): 压缩中层的原始字节 (worker 内) + 上传中层的压缩 blob (主线程)。
    // performance.memory 不计 ArrayBuffer backing store, 必须靠这里补上。
    let memInflight = 0;
    // 进度回调包装: 注入当前在途内存; 中止后不再上报 (避免取消后 UI 还跳动)
    const onProgressMem = (p) => { if (this.abortSignal?.aborted) return; onProgress({ ...p, memInflight }); };
    const waitSlot = async (size) => {
      while (inFlightBytes + size > PIPELINE_MAX_INFLIGHT_BYTES) {
        if (this.abortSignal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
        const pending = [...pipelineJobs.values()].filter((j) => !j.done);
        if (pending.length === 0) break;
        await Promise.race(pending.map((j) => j.p));
      }
    };

    const stream = file.stream().pipeThrough(new DecompressionStream('gzip'));
    await this._walkTarStream(stream, async ({ name: entryName, size, data }) => {
      const idx = entryToIndex.get(entryName);
      if (idx == null) return false; // not a layer we need -> parser skips it
      const layer = plan.layers[idx];
      const layerStartTs = Date.now();
      // 先判定走哪条路径 (并行流水线 vs 串行流式), 供 UI 标注 "并行上传" / "边解压边传"
      const head = size >= 2 ? await data.peek(2) : new Uint8Array(0);
      const alreadyGzip = head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b;
      const isParallel = layer.kind === 'docker' && !alreadyGzip && size <= PIPELINE_BUFFER_LIMIT;
      // size = 原始层大小: 压缩阶段 UI 可用 bytes/size 估算层内进度
      // startedAt: UI 用它实时走秒显示层耗时; mode: UI 标注并行/串行
      layerStates[idx] = { digest: '', status: 'compressing', bytes: 0, size, startedAt: layerStartTs, mode: isParallel ? 'parallel' : 'stream' };
      onProgressMem({ layerIndex: idx + 1, totalLayers: plan.layers.length, layerBytes: 0, totalBytes, phase: 'compressing', layerStates });

      // 流水线路径: 小 docker 原始层 -> 缓冲 -> 后台 job (Worker 压缩 + 并行上传)
      // 注意: 层本身已是 gzip (1f 8b) 时不能进流水线 (会二次压缩), 走串行 as-is 路径
      if (isParallel) {
        await waitSlot(size);

        // 公共收尾: 压缩结果 -> 上传 (上传并行度受 uploadSem 限制)。
        // held/memInflight: 原始字节 -> 压缩 blob 的内存记账 (UI 显示用)。
        const launchUpload = (getResult, rawHeld = size) => {
          const jobP = (async () => {
            let held = rawHeld;
            if (rawHeld) memInflight += rawHeld; // 原始字节 (整层缓冲路径才真正占用)
            try {
              const _tg0 = performance.now();
              const { blob, digest, size: csize } = await getResult();
              const _tg1 = performance.now();
              if (idx < 6) console.log('[timing] layer', idx + 1, 'gzip', Math.round(_tg1 - _tg0), 'ms');
              held = csize; memInflight += csize - rawHeld; // 原始字节释放, 压缩 blob 接管
              // digest 压缩完即已知, 上传中也要显示 (不再等 Pushed 才出现)
              layerStates[idx] = { ...(layerStates[idx] || {}), digest, status: 'uploading', bytes: 0, size: csize };
              onProgressMem({ layerIndex: idx + 1, totalLayers: plan.layers.length, layerBytes: 0, totalBytes, phase: 'uploading', layerStates });
              const st = await uploadSem.run(() => this._ensureBlobChunked(
                name, digest, blob, csize,
                'application/vnd.oci.image.layer.v1.tar+gzip',
                (sent) => {
                  layerStates[idx] = { ...(layerStates[idx] || {}), status: 'uploading', bytes: sent };
                  onProgressMem({ layerIndex: idx + 1, totalLayers: plan.layers.length, layerBytes: sent, totalBytes, phase: 'uploading', layerStates });
                },
                mountFrom,
              ));
              const elapsedMs = Date.now() - layerStartTs;
              layerStates[idx] = { digest, status: this._uiLayerStatus(st), bytes: csize, size: csize, elapsedMs, startedAt: layerStartTs };
              onProgressMem({ layerIndex: idx + 1, totalLayers: plan.layers.length, layerBytes: csize, totalBytes, phase: 'uploaded', layerStates });
              return { digest, size: csize, mounted: st === 'mounted' };
            } catch (err) {
              // 用户取消 (AbortError) 不刷"失败"状态: 整个上传已中止, UI 显示"已中断"
              if (err?.name !== 'AbortError') {
                console.error('[pipeline] layer', idx + 1, 'failed:', err);
                layerStates[idx] = { ...(layerStates[idx] || {}), status: 'failed', error: err?.message || String(err) };
                onProgressMem({ layerIndex: idx + 1, totalLayers: plan.layers.length, layerBytes: 0, totalBytes, phase: 'failed', layerStates });
              }
              throw err;
            } finally {
              memInflight -= held;
            }
          })();
          jobP.catch(() => {}); // walk 提前中止 (abort) 时避免 unhandled rejection
          const job = { size, done: false };
          job.p = jobP.finally(() => { job.done = true; inFlightBytes -= size; });
          job.p.catch(() => {}); // 同上: finally 派生 promise 也要有 handler
          pipelineJobs.set(entryName, job);
          inFlightBytes += size;
          return true;
        };

        const streamCtrl = await this._openGzipStream();
        if (streamCtrl) {
          // 流式路径: 边读边喂 Worker (背压), 主线程峰值只有单块 8MB, 不随层大小增长。
          // 效果: 180MB 层不再一次性分配 180MB (避免 GC 长任务), 压缩与读取重叠。
          const _tc0 = performance.now();
          let fed = 0;
          try {
            for await (const chunk of data.take(size, 8 * 1024 * 1024)) {
              const buf = new Uint8Array(chunk.byteLength);
              buf.set(chunk); // 脱离底层流缓冲, 可安全 transfer 给 Worker
              fed += buf.byteLength;
              layerStates[idx] = { ...(layerStates[idx] || {}), status: 'compressing', bytes: fed };
              onProgressMem({ layerIndex: idx + 1, totalLayers: plan.layers.length, layerBytes: fed, totalBytes, phase: 'compressing', layerStates });
              await streamCtrl.push(buf); // 背压: Worker 接收该块后才读下一块
            }
            const _tc1 = performance.now();
            if (idx < 6) console.log('[timing] layer', idx + 1, 'feed', Math.round(_tc1 - _tc0), 'ms', Math.round(size / 1048576) + 'MB');
          } catch (err) {
            streamCtrl.cancel(err);
            throw err;
          }
          return launchUpload(async () => {
            const res = await streamCtrl.finish();
            if (!res || !res.compressed) throw new Error('压缩 Worker 未返回结果');
            const blob = new Blob([res.compressed]);
            return { blob, digest: res.digest, size: blob.size };
          }, 0);
        }

        // 回退 (无 Worker / 单核): 整层分块读 + 池压缩
        const _tc0 = performance.now();
        const chunks = await data.takeChunked(size);
        const _tc1 = performance.now();
        if (idx < 6) console.log('[timing] layer', idx + 1, 'takeChunked', Math.round(_tc1 - _tc0), 'ms', Math.round(size / 1048576) + 'MB');
        return launchUpload(() => this._gzipAndDigestChunks(chunks, (sent) => {
          layerStates[idx] = { ...(layerStates[idx] || {}), status: 'compressing', bytes: sent };
          onProgressMem({ layerIndex: idx + 1, totalLayers: plan.layers.length, layerBytes: sent, totalBytes, phase: 'compressing', layerStates });
        }));
      }

      // 串行路径: 大 docker 层 / OCI 层 (已知 digest, 先 HEAD/mount 检查再流式)
      const _ts0 = performance.now();
      const desc = await this._streamLayerToRegistry(name, layer, data, size, (sent, phase) => {
        const prev = layerStates[idx] || {};
        // OCI 层 digest 在 manifest 里已知, 上传中即可显示; docker 大层压缩完才可知
        layerStates[idx] = { ...prev, digest: layer.kind === 'oci' ? layer.digest : (prev.digest || ''), status: phase, bytes: sent };
        onProgressMem({ layerIndex: idx + 1, totalLayers: plan.layers.length, layerBytes: sent, totalBytes, phase, layerStates });
      }, mountFrom);
      const _ts1 = performance.now();
      console.log('[timing] layer', idx + 1, 'serial', Math.round(_ts1 - _ts0), 'ms', Math.round(size / 1048576) + 'MB', desc.status);
      const elapsedMs = Date.now() - layerStartTs;
      layerStates[idx] = { digest: desc.digest, status: this._uiLayerStatus(desc.status), bytes: desc.size, size: desc.size, elapsedMs, startedAt: layerStartTs };
      onProgressMem({ layerIndex: idx + 1, totalLayers: plan.layers.length, layerBytes: desc.size, totalBytes, phase: 'uploaded', layerStates });
      doneByEntry.set(entryName, desc);
      return true;
    });

    // 等全部流水线 job 完成 (job 失败在此 reject, 中止上传)。
    // 与 abort 竞速: 取消时立即抛 AbortError, 不等"压缩中"的 job 跑完。
    const abortP = this._abortPromise();
    abortP.catch(() => {}); // 无 job / 未 abort 时避免 unhandled rejection
    for (const [entryName, job] of pipelineJobs) {
      doneByEntry.set(entryName, await Promise.race([job.p, abortP]));
    }

    const layers = plan.layers.map((l) => {
      const d = doneByEntry.get(l.entryName);
      if (!d) throw new Error(`Invalid archive: layer ${l.entryName} not found`);
      return { mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: d.digest, size: d.size };
    });

    // ---- manifest + tag ----
    const isOci = plan.kind === 'oci';
    const manifest = {
      schemaVersion: 2,
      mediaType: isOci ? 'application/vnd.oci.image.manifest.v1+json' : 'application/vnd.docker.distribution.manifest.v2+json',
      config: {
        mediaType: isOci ? 'application/vnd.oci.image.config.v1+json' : 'application/vnd.docker.container.image.v1+json',
        digest: configDigest,
        size: configBytes.byteLength,
      },
      layers,
    };
    const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
    const manifestDigest = `sha256:${await this._sha256Hex(manifestBytes)}`;
    onProgress({ layerIndex: plan.layers.length, totalLayers: plan.layers.length, layerBytes: 0, totalBytes, phase: 'manifest', done: true, elapsedMs: Date.now() - uploadStartTs });
    await this._putManifest(name, plan.resolvedTag, manifestBytes);

    return { manifestDigest, tag: plan.resolvedTag, elapsedMs: Date.now() - uploadStartTs };
  }

  /** Pass 1 of the streaming path: walk tar headers, keep small JSON payloads
   *  (manifest.json / index.json / oci-layout / config / small blobs). */
  async _scanGzipMetadata(file, onScanProgress = null) {
    // 优先后台 Worker 扫描 (主线程不卡, 页面可正常滑动); Worker 不可用/失败时回退主线程扫描。
    const workerMeta = await this._scanGzipMetadataInWorker(file, onScanProgress);
    if (workerMeta) return workerMeta;
    return this._scanGzipMetadataMainThread(file);
  }

  /** 主线程扫描 (回退路径): 会占满主线程 ~90s, 页面卡死, 但保证功能可用。 */
  async _scanGzipMetadataMainThread(file) {
    const meta = { entries: [], raw: new Map() };
    let totalDecompressed = 0;
    const stream = file.stream().pipeThrough(new DecompressionStream('gzip'));
    await this._walkTarStream(stream, async ({ name, size, data }) => {
      totalDecompressed += 512 + Math.ceil(size / 512) * 512; // 与 Worker 口径一致: tar 头 + 数据(补齐 512)
      meta.entries.push(name);
      const small = size <= 16 * 1024 * 1024;
      const isMeta = small && (
        name === 'manifest.json' ||
        name === 'index.json' ||
        name === 'oci-layout' ||
        /^[0-9a-f]{64}\.json$/.test(name) ||
        /^[0-9a-f]{64}\/json$/.test(name) || // docker config/layer json: <id>/json
        name.startsWith('blobs/sha256/')
      );
      if (isMeta) {
        meta.raw.set(name, await data.readExact(size));
        return true;
      }
      return false;
    });
    // 诊断: 大文件报 Unrecognized 时, 看 pass 1 到底扫到多少条目 / 有没有 manifest.json
    console.log('[scanGzipMetadata] entries=', meta.entries.length,
      'hasManifest=', meta.entries.includes('manifest.json'),
      'hasIndex=', meta.entries.includes('index.json'),
      'manifestLike=', meta.entries.filter((n) => /manifest/i.test(n)).slice(0, 10),
      'rawKeys=', [...meta.raw.keys()],
      'last20=', meta.entries.slice(-20));
    return { entries: meta.entries, raw: meta.raw, totalDecompressed };
  }

  /** 后台 Worker 扫描: 主线程不卡。成功返回 { entries, raw }; 任何失败返回 null (回退主线程)。 */
  _scanGzipMetadataInWorker(file, onScanProgress) {
    return new Promise((resolve) => {
      let worker;
      try {
        worker = new Worker(new URL('./scan.worker.js', import.meta.url), { type: 'module' });
      } catch (err) {
        resolve(null); // Worker 创建失败 -> 回退主线程
        return;
      }
      const id = Math.random().toString(36).slice(2);
      let settled = false;
      const cleanup = () => { clearTimeout(timer); try { worker.terminate(); } catch {} };
      // 安全网: 20 分钟还没扫完 (异常/卡死), 终止并回退主线程
      const timer = setTimeout(() => {
        if (settled) return; settled = true; cleanup(); resolve(null);
      }, 20 * 60 * 1000);
      const onAbort = () => {
        if (settled) return; settled = true; cleanup();
        resolve(null); // 中止: 回退 (主线程扫描也会因 abort 抛错)
      };
      if (this.abortSignal) {
        if (this.abortSignal.aborted) { onAbort(); return; }
        this.abortSignal.addEventListener('abort', onAbort, { once: true });
      }
      worker.onmessage = (e) => {
        const d = e.data;
        if (d.id !== id) return;
        if (d.type === 'progress') { if (onScanProgress) onScanProgress(d); return; }
        if (settled) return;
        if (d.type === 'done') {
          settled = true; cleanup();
          // Worker 只回传 count + first20 + raw (不传全量 entries, 避免大数组结构化克隆卡顿)
          resolve({ count: d.count, first20: d.first20 || [], raw: new Map(d.raw), totalDecompressed: d.decompressed || 0 });
          return;
        }
        if (d.type === 'error') {
          settled = true; cleanup();
          resolve(null); // 回退主线程
        }
      };
      worker.onerror = () => {
        if (settled) return; settled = true; cleanup();
        resolve(null); // 回退主线程
      };
      worker.postMessage({ id, file });
    });
  }

  /** Resolve archive format + the exact entries to upload from captured metadata. */
  _resolveStreamingPlan(meta, tag) {
    const decoder = new TextDecoder('utf-8');
    const text = (n) => { const b = meta.raw.get(n); return b == null ? null : decoder.decode(b); };
    const hasManifest = meta.raw.has('manifest.json');
    // oci-layout 必被 isMetaEntry 捕获进 raw (极小文件), 无需再查全量 entries
    const hasOciLayout = meta.raw.has('oci-layout');
    const hasIndex = meta.raw.has('index.json');
    // 条目数/前 20 条 (报错诊断用): Worker 路径回传 count+first20, 主线程回退路径有全量 entries
    const entryCount = meta.count ?? (meta.entries ? meta.entries.length : 0);
    const first20 = meta.first20 ?? (meta.entries ? meta.entries.slice(0, 20) : []);

    let kind;
    if (hasOciLayout || (hasIndex && !hasManifest)) kind = 'oci';
    else if (hasManifest) kind = 'docker';
    else if (hasIndex) kind = 'oci';
    else throw new Error(`Unrecognized archive: need manifest.json (docker) or index.json+oci-layout (OCI). ` +
      `pass1 扫到 ${entryCount} 个条目; 前 20: ${first20.join(', ') || '(空)'}`);

    if (kind === 'docker') {
      const manifestList = JSON.parse(text('manifest.json'));
      const dm = Array.isArray(manifestList)
        ? (manifestList.find((m) => m && (m.Config || m.Layers)) || manifestList[0])
        : manifestList;
      if (!dm || !dm.Config || !Array.isArray(dm.Layers)) {
        throw new Error('Invalid docker-archive: missing Config or Layers in manifest.json');
      }
      const layers = dm.Layers.map((entryName) => ({ entryName, kind: 'docker' }));
      const resolvedTag = tag ||
        (Array.isArray(dm.RepoTags) && dm.RepoTags[0] ? String(dm.RepoTags[0]).split(':').pop() : 'latest');
      return { kind, configEntryName: dm.Config, layers, resolvedTag };
    }

    // OCI layout: index.json -> manifest blob -> config + layer digests.
    const idx = JSON.parse(text('index.json'));
    const chosen = (idx.manifests || [])[0];
    if (!chosen || !chosen.digest) throw new Error('Invalid OCI layout: no manifest in index.json');
    let mText = text(this._ociBlobName(chosen.digest));
    if (mText == null) throw new Error(`Invalid OCI layout: manifest blob ${chosen.digest} not found`);
    let m = JSON.parse(mText);
    if (Array.isArray(m.manifests) && !m.config) {
      const sub = (m.manifests || [])[0];
      if (!sub || !sub.digest) throw new Error('Invalid OCI manifest list: empty');
      const subText = text(this._ociBlobName(sub.digest));
      if (subText == null) throw new Error(`Invalid OCI manifest list: sub-manifest ${sub.digest} not found`);
      m = JSON.parse(subText);
    }
    if (!m.config || !Array.isArray(m.layers)) {
      throw new Error('Invalid OCI layout: missing config or layers in manifest');
    }
    const layers = m.layers.map((l) => ({
      entryName: this._ociBlobName(l.digest),
      kind: 'oci',
      digest: l.digest,
    }));
    const resolvedTag = tag ||
      (chosen.annotations && chosen.annotations['org.opencontainers.image.ref.name']) || 'latest';
    return { kind, configEntryName: this._ociBlobName(m.config.digest), layers, resolvedTag };
  }

  /** `blobs/sha256/<hex>` for a digest (handles bare hex too). */
  _ociBlobName(digest) {
    const s = String(digest);
    const hex = s.includes(':') ? s.slice(s.indexOf(':') + 1) : s;
    return `blobs/sha256/${hex}`;
  }

  /** Stream one tar entry into the registry. OCI layers are already gzip and have a
   *  known digest (HEAD-skip / cross-repo mount when present); docker layers are
   *  compressed on the fly. */
  async _streamLayerToRegistry(repoName, layer, data, size, onProgress, mountFrom) {
    const contentType = 'application/vnd.oci.image.layer.v1.tar+gzip';
    const knownDigest = layer.kind === 'oci' ? layer.digest : null;

    if (knownDigest && await this._checkBlobExists(repoName, knownDigest)) {
      await data.skip(size);
      onProgress(size, 'uploaded');
      return { digest: knownDigest, size, status: 'exists' };
    }

    // Cross-repo mount: digest is known (OCI layer) and the blob exists in one of
    // the candidate repos -> zero transfer, just discard the bytes.
    if (knownDigest && await this._tryMountBlob(repoName, knownDigest, mountFrom)) {
      await data.skip(size);
      onProgress(size, 'mounted');
      return { digest: knownDigest, size, mounted: true, status: 'mounted' };
    }

    const head = size >= 2 ? await data.peek(2) : new Uint8Array(0);
    // OCI blobs are already-compressed blobs -> upload as-is. docker layers are
    // normally raw tar, but upload as-is too if they already start with gzip magic.
    const uploadAsIs = layer.kind === 'oci' || (head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b);

    // docker raw layers: the digest is only known AFTER compression. For layers small
    // enough to buffer, compress+hash first, then let _ensureBlobChunked HEAD-check the
    // registry and skip the upload when the blob already exists (re-upload cache).
    // Larger layers stream straight to the registry (no cache) to bound memory.
    if (!knownDigest && !uploadAsIs && size <= LAYER_BUFFER_LIMIT) {
      const { blob, digest, size: csize } = await this._compressLayerToBlob(data, size, (sent) => onProgress(sent, 'compressing'));
      const st = await this._ensureBlobChunked(repoName, digest, blob, csize, contentType, (sent) => onProgress(sent, 'uploading'), mountFrom);
      onProgress(csize, st === 'mounted' ? 'mounted' : 'uploaded');
      return { digest, size: csize, mounted: st === 'mounted', status: st };
    }

    // Stream straight to the registry (OCI as-is, or large docker layers).
    const sink = new _BlobSink(this, repoName, knownDigest, contentType);
    await sink.start();

    if (uploadAsIs) {
      for await (const chunk of data.take(size)) {
        if (this.abortSignal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
        await sink.write(chunk);
        onProgress(sink.total, 'uploading');
      }
    } else {
      const cs = new CompressionStream('gzip');
      const writer = cs.writable.getWriter();
      const reader = cs.readable.getReader();
      // 取消竞速: consume 侧 (sink.write -> PATCH fetch, 带 signal) 在 abort 时会先死,
      // 但主循环若正卡在 writer.write 的背压上 (readable 侧无人读 -> 背压永不释放)
      // 就会永久挂起, 表现为"点一次取消没立即中断"。让主循环每块都跟 abort 竞速,
      // 取消时立即抛 AbortError, 不再等背压。
      const abortP = this._abortPromise();
      abortP.catch(() => {}); // 未 abort 时避免 unhandled rejection
      const consume = (async () => {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          await sink.write(value);
          onProgress(sink.total, 'uploading');
        }
      })();
      consume.catch(() => {}); // 中止时 consume 先死, 避免 unhandled rejection
      for await (const chunk of data.take(size)) {
        if (this.abortSignal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
        await Promise.race([writer.write(chunk), abortP]);
      }
      await writer.close();
      await consume;
    }

    const desc = await sink.finish();
    onProgress(desc.size, 'uploaded');
    return { ...desc, status: 'uploaded' };
  }

  /** Compress a raw layer entry into a Blob, hashing incrementally (no whole-tar
   *  buffering). Returns {blob, digest, size} so the caller can HEAD-check and skip. */
  async _compressLayerToBlob(data, size, onBytes) {
    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    const reader = cs.readable.getReader();
    const hashWorker = new HashWorker();
    const parts = [];
    let total = 0;
    const consume = (async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        hashWorker.update(value); // 哈希丢后台 Worker, 主线程不碰
        parts.push(value);
        total += value.byteLength;
        if (onBytes) onBytes(total);
      }
    })();
    try {
      for await (const chunk of data.take(size)) {
        await writer.write(chunk);
      }
      await writer.close();
      await consume;
      const digest = `sha256:${await hashWorker.finish()}`;
      const blob = new Blob(parts, { type: 'application/octet-stream' });
      return { blob, digest, size: total };
    } finally {
      hashWorker.terminate();
    }
  }

  /** Sequential tar walk over a decompressed byte stream. The handler must consume
   *  exactly `size` bytes (return true) or nothing (return false, parser skips). */
  async _walkTarStream(stream, handler) {
    const data = new _ByteStream(stream, this.abortSignal);
    const decoder = new TextDecoder('utf-8');
    let count = 0;
    let endReason = 'eof';
    let pending = null; // 预读 header: 多成员 tar 里, 零块(成员分隔)后的下一条目
    while (true) {
      let header;
      if (pending) { header = pending; pending = null; }
      else {
        try {
          header = await data.readExact(512);
        } catch (err) {
          if (err?.name === 'AbortError') throw err; // 用户取消: 不能当 EOF 吞掉
          endReason = `readExact-throw: ${err?.message || err}`;
          break;
        }
      }
      if (this._isZeroBlock(header)) {
        // 零块: 可能是真结束(后接 EOF), 也可能是多成员 tar 的成员分隔(后接下一成员条目).
        // 向后探测: 跳过连续零块; 遇到有效 tar 头 → 继续(多成员); 遇到 EOF/垃圾 → 结束.
        let isEnd = false;
        while (true) {
          let probe;
          try { probe = await data.readExact(512); }
          catch (err) {
            if (err?.name === 'AbortError') throw err;
            isEnd = true; break;
          }
          if (this._isZeroBlock(probe)) continue; // 继续跳过零块
          if (!this._looksLikeTarHeader(probe)) { isEnd = true; break; } // 尾部垃圾, 当结束
          pending = probe; // 有效 header → 下一成员, 继续走
          break;
        }
        if (isEnd) { endReason = 'zero-block'; break; }
        continue;
      }
      count++;
      const name = this._parseTarString(decoder, header, 0, 100);
      const prefix = this._parseTarString(decoder, header, 345, 155);
      const fullName = ((prefix ? prefix + '/' : '') + name).replace(/^\.\//, '');
      const size = this._parseTarSizeFromHeader(header);
      const typeFlag = String.fromCharCode(header[156] || 48);
      const padded = Math.ceil(size / 512) * 512;
      let consumed = false;
      if (fullName && typeFlag !== '5') {
        consumed = await handler({ name: fullName, size, typeFlag, data });
      }
      if (!consumed) await data.skip(size);
      await data.skip(padded - size);
    }
    console.log('[walkTarStream] ended:', endReason, 'entries=', count);
  }

  /** Detect archive type: 'docker' (docker-archive) or 'oci' (OCI layout).
   *  OCI tars (nerdctl/ctr/zot export) carry blobs/ + oci-layout; docker-archive has manifest.json + layer files. */
  async _detectFormat(_file, index) {
    // OCI: has oci-layout, or blobs/ dir, or index.json without a docker manifest.json+Repository
    const hasOciLayout = index.get('oci-layout');
    const hasIndex = index.get('index.json');
    const hasDockerManifest = index.get('manifest.json');
    if (hasOciLayout || (hasIndex && !hasDockerManifest)) return 'oci';
    if (hasDockerManifest) return 'docker';
    if (hasIndex) return 'oci';
    throw new Error('Unrecognized archive: need manifest.json (docker) or index.json+oci-layout (OCI)');
  }

  /** OCI tar stores blobs under `blobs/sha256/<hex>` (or bare `<hex>`). Map each digest
   *  (sha256:<hex>) to the actual entry key so lookups by digest work. */
  _normalizeOciKeys(index) {
    for (const key of Array.from(index.keys())) {
      let hex = null;
      if (key.startsWith('blobs/sha256/')) hex = key.slice('blobs/sha256/'.length);
      else if (/^[0-9a-f]{64}$/.test(key)) hex = key; // bare digest-hex path
      if (hex) {
        const digest = `sha256:${hex}`;
        if (!index.has(digest)) index.set(digest, index.get(key));
      }
    }
  }
  _hexOf(d) { return String(d).slice(String(d).indexOf(':') + 1); }

  /** Ensure one layer blob. docker: stream-gzip raw layer. OCI: upload the already-compressed blob as-is. */
  async _ensureLayerBlob(name, kind, layerName, file, index, onProgress, i, total, mountFrom) {
    const entry = index.get(layerName) || index.get(this._hexOf(layerName));
    if (!entry) {
      throw new Error(kind === 'oci'
        ? `Invalid OCI layout: layer blob ${layerName} not found`
        : `Invalid docker-archive: layer ${layerName} not found`);
    }
    if (kind === 'oci') {
      // OCI 层 digest 在 manifest 里已知 (layerName = sha256:<hex>), 先报出来让 UI 立即可见
      const digest = layerName;
      if (onProgress) onProgress({ phase: 'uploading', layerIndex: i + 1, totalLayers: total, digest });
      const bytes = await this._readEntryBytes(file, entry);
      // 完整性校验: blob 必须与 manifest 声明的 digest 一致 (不一致 = 文件损坏, 明确报错)
      const actual = `sha256:${await this._sha256Hex(bytes)}`;
      if (actual !== digest) {
        throw new Error(`Layer digest mismatch: manifest ${digest}, actual ${actual}`);
      }
      // 分块上传 (4MB/块), 避免单 PATCH 大 blob 撞 registry 读超时 (zot 60s)
      const st = await this._ensureBlobChunked(name, digest, bytes, bytes.byteLength, undefined, (sent) => {
        if (onProgress) onProgress({ phase: 'uploading', layerIndex: i + 1, totalLayers: total, layerBytes: sent, layerSize: bytes.byteLength, digest });
      }, mountFrom);
      return { mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest, size: bytes.byteLength, status: st };
    }
    const layerDigest = await this._digestAndGzipForUpload(name, layerName, file, entry, onProgress, i, total, mountFrom);
    return layerDigest;
  }

  /** docker path: stream-gzip a raw layer, ensure its blob, return the layer descriptor. */
  /** docker path: ensure a layer blob. If the layer entry is ALREADY gzip-compressed
   *  (file starts with 1f 8b), upload it as-is (skip re-gzip, save CPU); otherwise
   *  stream-gzip the raw layer. Returns the layer descriptor. */
  async _digestAndGzipForUpload(name, layerName, file, entry, onProgress, i, total, mountFrom) {
    const totalBytes = file.size || 0;
    // Probe the layer entry's first 2 bytes: gzip magic (0x1f 0x8b) means already compressed.
    const head = new Uint8Array(await file.slice(entry.offset, entry.offset + 2).arrayBuffer());
    const alreadyGzip = head[0] === 0x1f && head[1] === 0x8b;
    if (alreadyGzip) {
      // Already compressed -> upload bytes as-is, digest = sha256 of the (gzipped) bytes.
      const bytes = await this._readEntryBytes(file, entry);
      const digest = `sha256:${await this._sha256Hex(bytes)}`;
      onProgress({ layerIndex: i + 1, totalLayers: total, layerBytes: 0, totalBytes, phase: 'uploading', skippedGzip: true, layerSize: bytes.byteLength });
      const st = await this._ensureBlobChunked(
        name, digest, bytes, bytes.byteLength,
        'application/vnd.oci.image.layer.v1.tar+gzip',
        (sent) => onProgress({ layerIndex: i + 1, totalLayers: total, layerBytes: sent, totalBytes, phase: 'uploading', layerSize: bytes.byteLength }),
        mountFrom,
      );
      return { mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest, size: bytes.byteLength, status: st };
    }
    // Raw layer -> stream-gzip + digest + chunked upload.
    const { blob, digest, size } = await this._gzipAndDigest(file, entry, (bytesDone) => {
      onProgress({ layerIndex: i + 1, totalLayers: total, layerBytes: bytesDone, totalBytes, phase: 'compressing' });
    });
    const layerDigest = digest.startsWith('sha256:') ? digest : `sha256:${digest}`;
    const st = await this._ensureBlobChunked(
      name, layerDigest, blob, size,
      'application/vnd.oci.image.layer.v1.tar+gzip',
      (sent) => onProgress({ layerIndex: i + 1, totalLayers: total, layerBytes: sent, totalBytes, phase: 'uploading', layerSize: size }),
      mountFrom,
    );
    return { mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: layerDigest, size, status: st };
  }

  /** 层结果 ('exists'/'mounted'/'uploaded') -> UI 状态 ('skipped'/'mounted'/'done')。
   *  'exists' = blob 已在 registry (HEAD 200, 零传输); 'mounted' = 跨 repo mount 成功; 'uploaded' = 实际上传。 */
  _uiLayerStatus(st) {
    if (st === 'uploaded') return 'done';
    if (st === 'exists') return 'skipped';
    return 'mounted';
  }

  // ---------- registry helpers ----------

  _repoName(projectOrObj, image) {
    // 兼容 _repoName({project,image}) 和 _repoName(project, image) 两种调用
    const proj = typeof projectOrObj === 'object' ? projectOrObj?.project : projectOrObj;
    const img = typeof projectOrObj === 'object' ? projectOrObj?.image : image;
    const p = String(proj || '').replace(/^\/+|\/+$/g, '');
    const i = String(img || '').replace(/^\/+|\/+$/g, '');
    if (!p || !i) throw new Error('project and image are required');
    return `${p}/${i}`;
  }

  /** OCI distribution spec: repo name may contain '/'. Encode each segment
   *  separately and keep the slashes (zot returns 404 for %2F-encoded names). */
  _repoPath(name) {
    return String(name || '')
      .split('/')
      .filter(Boolean)
      .map(encodeURIComponent)
      .join('/');
  }

  /** Digest refs contain ':' (sha256:...); zot rejects %3A, keep it literal. */
  _refPath(ref) {
    return encodeURIComponent(String(ref || '')).replace(/%3A/gi, ':');
  }

  _headers(extra = {}) {
    const h = { ...extra };
    if (this._authHeader) h['Authorization'] = this._authHeader;
    return h;
  }

  /** 带重试的 fetch (指数退避)，用于 registry 管理 API，网络抖动时自动重试。 */
  async _fetchWithRetry(url, opts = {}) {
    let lastErr;
    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      try {
        return await fetch(url, { ...opts, signal: this.abortSignal });
      } catch (err) {
        lastErr = err;
        if (err?.name === 'AbortError') throw err; // 用户主动中止，不重试
        if (attempt === this.maxRetries) break;
        await this._sleep(300 * attempt);
      }
    }
    throw lastErr;
  }

  async _checkBlobExists(name, digest) {
    // HEAD /v2/<name>/blobs/sha256:<digest> - 200 means already present
    const ref = digest.startsWith('sha256:') ? digest : `sha256:${digest}`;
    const url = `${this.baseUrl}/${name}/blobs/${ref}`;
    const res = await fetch(url, { method: 'HEAD', headers: this._headers(), signal: this.abortSignal });
    if (res.status === 200) return true;
    if (res.status === 404) return false;
    if (res.status === 401 || res.status === 403) throw new Error(`Blob HEAD unauthorized (${res.status})`);
    return false;
  }

  /** Resolve the cross-repo mount candidate list:
   *  1) auto: every repo in _catalog whose image name (last path segment) equals
   *     the target image name — same name across different namespaces/projects;
   *  2) plus the repos the user typed in the 跨仓库复用 field.
   *  The target repo itself is excluded (already covered by the HEAD check).
   *  Catalog failure (404/403/network) silently degrades to the manual list only. */
  async _resolveMountCandidates(name, image, manualRepos) {
    const set = new Set();
    const base = String(image || '').split('/').pop();
    if (base) {
      try {
        const cat = await this.listRepositories();
        for (const r of cat?.repositories || []) {
          if (r && r !== name && r.split('/').pop() === base) set.add(r);
        }
      } catch { /* catalog unavailable -> auto part skipped */ }
    }
    for (const r of manualRepos || []) {
      if (r && r !== name) set.add(r);
    }
    return [...set];
  }

  /** 全库扫描: _catalog -> 每 repo tags/list -> 每 tag manifests -> 收集层 digest。
   *  返回 Map<digest, repo> (每个 digest 记一个拥有它的 repo, mount 时任一即可)。
   *  manifest list (多架构) 展开子 manifest; 单个 tag 失败跳过, 仅 catalog 失败致命。
   *  请求数 = 1 + repo 数 + tag 数 (+ 多架构子 manifest), 大库耗时数分钟。 */
  async _scanDigestMap(onProgress = () => {}) {
    const cat = await this.listRepositories();
    const repos = cat?.repositories || [];
    const map = new Map();
    // pass 1: 所有 repo 的 tag 列表
    const repoTags = new Array(repos.length).fill(null);
    let tagsTotal = 0;
    await this._mapPool(repos, 8, async (repo, i) => {
      try {
        const t = await this.listTags(repo);
        repoTags[i] = t?.tags || [];
        tagsTotal += repoTags[i].length;
      } catch { /* 列不出 tags 的 repo 跳过 */ }
    });
    // pass 2: 所有 tag 的 manifest, 收集层 digest
    let tagsDone = 0;
    await this._mapPool(repos, 8, async (repo, i) => {
      const tags = repoTags[i];
      if (!tags) return;
      for (const tag of tags) {
        try {
          const { manifest } = await this.getManifest(repo, tag);
          this._collectManifestLayers(manifest, repo, map);
          if (Array.isArray(manifest.manifests)) {
            // manifest list (多架构) -> 拉子 manifest
            await this._mapPool(manifest.manifests, 8, async (sub) => {
              try {
                const { manifest: subM } = await this.getManifest(repo, sub.digest);
                this._collectManifestLayers(subM, repo, map);
              } catch { /* 跳过 */ }
            });
          }
        } catch { /* 单个 tag 失败跳过 */ }
        tagsDone++;
        if (tagsDone % 20 === 0 || tagsDone === tagsTotal) onProgress({ repos: repos.length, tagsDone, tagsTotal });
      }
    });
    return map;
  }

  _collectManifestLayers(manifest, repo, map) {
    for (const l of manifest?.layers || []) {
      if (l?.digest && !map.has(l.digest)) map.set(l.digest, repo);
    }
  }

  /** 通用并发池: 最多 concurrency 个 fn(item, i) 并行跑完 items。 */
  async _mapPool(items, concurrency, fn) {
    const n = items.length;
    if (!n) return;
    let next = 0;
    const workers = Array.from({ length: Math.min(concurrency, n) }, async () => {
      while (true) {
        const i = next++;
        if (i >= n) return;
        await fn(items[i], i);
      }
    });
    await Promise.all(workers);
  }

  /** 取全库 digest->repo 表 (会话级缓存, single-flight)。 */
  async _ensureDigestRepoMap(onProgress) {
    if (_digestRepoMap) return _digestRepoMap;
    if (!_digestRepoMapPromise) {
      _digestRepoMapPromise = this._scanDigestMap(onProgress)
        .then((map) => { _digestRepoMap = map; return map; })
        .catch((err) => { _digestRepoMapPromise = null; throw err; });
    }
    return _digestRepoMapPromise;
  }

  /** Cross-repo blob mount (zero transfer):
   *  POST /v2/<name>/blobs/uploads/?mount=<digest>&from=<repo>
   *  201 = mounted, done. 202 = mount failed but the registry opened a normal
   *  upload session -> DELETE it (best effort) to avoid leaking, try next candidate.
   *  404/401/403 = candidate repo unusable, try next. Returns true on success.
   *  Few candidates (<=3, user-typed) are probed sequentially; many (auto-discovered)
   *  in parallel, so one layer costs ~one round-trip regardless of candidate count. */
  async _tryMountBlob(name, digest, fromRepos) {
    const candidates = (fromRepos || []).filter((f) => f && f !== name);
    // 全库复用: digest->repo 表里有这层 -> 把所在源 repo 加进候选 (跨镜像名复用)
    if (this.fullLibReuse && _digestRepoMap) {
      const from = _digestRepoMap.get(digest);
      if (from && from !== name && !candidates.includes(from)) candidates.push(from);
    }
    if (!candidates.length) return false;
    if (candidates.length <= 3) return this._tryMountBlobSeq(name, digest, candidates);
    return this._tryMountBlobParallel(name, digest, candidates);
  }

  async _tryMountBlobSeq(name, digest, candidates) {
    for (const from of candidates) {
      if (await this._mountProbe(name, digest, from)) return true;
    }
    return false;
  }

  async _tryMountBlobParallel(name, digest, candidates) {
    const results = await Promise.allSettled(candidates.map((from) => this._mountProbe(name, digest, from)));
    if (this.abortSignal?.aborted) {
      throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
    }
    return results.some((r) => r.status === 'fulfilled' && r.value === true);
  }

  /** Probe one candidate repo. Definitive misses are cached for the session. */
  async _mountProbe(name, digest, from) {
    const ref = digest.startsWith('sha256:') ? digest : `sha256:${digest}`;
    const key = `${from}|${ref}`;
    if (this._mountMissCache.has(key)) return false;
    const url = `${this.baseUrl}/${name}/blobs/uploads/?mount=${ref}&from=${from}`;
    let res;
    try {
      res = await fetch(url, { method: 'POST', headers: this._headers(), body: '', signal: this.abortSignal });
    } catch (err) {
      if (err?.name === 'AbortError') throw err; // 用户主动中止，立即传播
      return false; // 瞬时网络抖动 -> 不缓存, 跳过该候选
    }
    if (res.status === 201) return true;
    if (res.status === 202) {
      // mount failed, but a session was opened -> close it (best effort)
      const loc = res.headers.get('Location');
      if (loc) {
        try {
          await fetch(this._resolveLocation(loc), { method: 'DELETE', headers: this._headers(), signal: this.abortSignal });
        } catch { /* best effort */ }
      }
    }
    // 202/404/401/403 等确定性响应 -> 缓存失败, 本会话不再探测该组合
    this._mountMissCache.add(key);
    return false;
  }

  async _initiateUpload(name) {
    // POST /v2/<name>/blobs/uploads/ -> Location header
    const url = `${this.baseUrl}/${name}/blobs/uploads/`;
    const res = await fetch(url, { method: 'POST', headers: this._headers(), body: '', signal: this.abortSignal });
    if (!(res.status === 202 || res.status === 201)) {
      const t = await res.text().catch(() => '');
      throw new Error(`Initiate upload failed (${res.status}): ${t}`);
    }
    const loc = res.headers.get('Location');
    if (!loc) throw new Error('Upload initiation missing Location header');
    return this._resolveLocation(loc);
  }

  _resolveLocation(loc) {
    if (!loc) return this.baseUrl;
    // Absolute URL -> use as-is.
    if (/^https?:\/\//i.test(loc)) return loc;
    // Relative Location (e.g. "/v2/<name>/blobs/uploads/uuid").
    // If baseUrl is absolute, resolve relative to it (works in node fetch + browser).
    // If baseUrl is relative (e.g. "/v2"), return the absolute path (works in browser via window.location).
    if (loc.startsWith('/')) {
      if (/^https?:\/\//i.test(this.baseUrl)) {
        // absolute baseUrl -> take "scheme://host" prefix, append relative loc
        const prefix = this.baseUrl.match(/^[a-z]+:\/\/[^/]+/i);
        return (prefix ? prefix[0] : '') + loc;
      }
      return loc; // relative baseUrl (browser) -> absolute path loc
    }
    const base = this.baseUrl.replace(/\/+$/, '');
    return `${base}/${loc}`;
  }

  async _ensureBlob(name, digest, bytes, contentType, mountFrom) {
    if (await this._checkBlobExists(name, digest)) return 'exists';
    if (await this._tryMountBlob(name, digest, mountFrom)) return 'mounted';
    let location = await this._initiateUpload(name);
    // 单块 PATCH 传完整 blob 后，PUT 不再带 body（避免重复上传导致 416）
    let err = null;
    let ok = false;
    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      try {
        location = await this._patchChunk(location, bytes, 0, bytes.byteLength, 0);
        ok = true;
        break;
      } catch (e) {
        err = e;
        if (e?.name === 'AbortError') throw e; // 用户主动中止，立即传播
        if (e?.status === 416) {
          // 416: upload session 已失效 -> 重建 session 后重试同一块
          location = await this._initiateUpload(name);
          continue;
        }
        if (attempt === this.maxRetries) break;
        await this._sleep(300 * attempt);
      }
    }
    if (!ok) throw new Error(`PATCH chunk failed after ${this.maxRetries} retries: ${err?.message || err}`);
    await this._putUpload(location, digest, null, contentType);
    return 'uploaded';
  }

  async _ensureBlobChunked(name, digest, blob, size, contentType, onSent, mountFrom) {
    if (await this._checkBlobExists(name, digest)) {
      if (onSent) onSent(size);
      return 'exists';
    }
    if (await this._tryMountBlob(name, digest, mountFrom)) {
      if (onSent) onSent(size);
      return 'mounted';
    }
    let location = await this._initiateUpload(name);
    let offset = 0;
    while (offset < size) {
      const end = Math.min(offset + this.chunkSize, size);
      // Blob.slice / TypedArray.subarray 均惰性视图, 无拷贝; ArrayBuffer 包一层视图再 subarray
      const chunk = (blob instanceof Blob) ? blob.slice(offset, end) : new Uint8Array(blob).subarray(offset, end);
      try {
        location = await this._patchChunkWithRetry(location, chunk, offset, end, size);
      } catch (err) {
        if (err?.name === 'AbortError') throw err; // 用户主动中止，立即传播
        if (err?.status !== 416) throw err;
        // 416: upload session 已失效 -> 重建 session 后从头重传整个 blob
        location = await this._initiateUpload(name);
        offset = 0;
        continue;
      }
      offset = end;
      if (onSent) onSent(offset);
    }
    await this._putUpload(location, digest, null, contentType);
    return 'uploaded';
  }

  async _patchChunkWithRetry(location, chunkBlob, start, end, totalSize) {
    let lastErr;
    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      try {
        return await this._patchChunk(location, chunkBlob, start, end, totalSize);
      } catch (err) {
        lastErr = err;
        if (err?.name === 'AbortError') throw err; // 用户主动中止，立即传播，不重试
        // 416: upload session 已失效，重试同一 session 无意义 -> 直接抛出，由调用方重建 session
        if (err?.status === 416) throw err;
        if (attempt === this.maxRetries) break;
        await this._sleep(300 * attempt);
      }
    }
    throw new Error(`PATCH chunk ${start}-${end} failed after ${this.maxRetries} retries: ${lastErr?.message || lastErr}`);
  }

  async _patchChunk(location, body, start, end, _totalSize) {
    const contentLength = (body instanceof Blob) ? body.size : body.byteLength;
    const headers = this._headers({
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(contentLength),
      'Content-Range': `${start}-${end - 1}`,
    });
    const res = await fetch(location, { method: 'PATCH', headers, body, signal: this.abortSignal });
    if (!(res.status === 202 || res.status === 201 || res.status === 204)) {
      const t = await res.text().catch(() => '');
      const e = new Error(`PATCH failed (${res.status}): ${t}`);
      e.status = res.status;
      throw e;
    }
    const next = res.headers.get('Location');
    return next ? this._resolveLocation(next) : location;
  }

  async _putUpload(location, digest, body, contentType) {
    const sep = location.includes('?') ? '&' : '?';
    const ref = digest.startsWith('sha256:') ? digest : `sha256:${digest}`;
    const url = `${location}${sep}digest=${ref}`;
    const headers = this._headers({ 'Content-Type': contentType || 'application/octet-stream' });
    if (body !== null && body !== undefined) {
      const len = (body instanceof Blob) ? body.size : body.byteLength;
      headers['Content-Length'] = String(len);
    }
    const res = await fetch(url, { method: 'PUT', headers, body: body ?? null, signal: this.abortSignal });
    if (!(res.status === 201 || res.status === 200 || res.status === 202)) {
      const t = await res.text().catch(() => '');
      throw new Error(`PUT blob finalize failed (${res.status}): ${t}`);
    }
    const got = res.headers.get('Docker-Content-Digest');
    if (got && got !== ref) {
      throw new Error(`Digest mismatch after PUT: expected ${ref}, got ${got}`);
    }
    return res;
  }

  async _putManifest(name, tag, manifestBytes) {
    const url = `${this.baseUrl}/${name}/manifests/${encodeURIComponent(tag)}`;
    const res = await fetch(url, {
      method: 'PUT',
      headers: this._headers({
        'Content-Type': 'application/vnd.oci.image.manifest.v1+json',
        'Content-Length': String(manifestBytes.byteLength),
      }),
      body: manifestBytes,
      signal: this.abortSignal,
    });
    if (!(res.status === 201 || res.status === 200)) {
      const t = await res.text().catch(() => '');
      throw new Error(`PUT manifest failed (${res.status}): ${t}`);
    }
    return res;
  }

  // ---------- registry management API ----------

  /** GET /v2/_catalog -> { repositories: [...] } */
  async listRepositories() {
    const url = `${this.baseUrl}/_catalog`;
    const res = await this._fetchWithRetry(url, { method: 'GET', headers: this._headers() });
    if (!res.ok) throw new Error(`Catalog failed (${res.status})`);
    return res.json();
  }

  /** GET /v2/{name}/tags/list -> { name, tags: [...] } */
  async listTags(name) {
    const url = `${this.baseUrl}/${this._repoPath(name)}/tags/list`;
    const res = await this._fetchWithRetry(url, { method: 'GET', headers: this._headers() });
    if (!res.ok) throw new Error(`Tags list failed (${res.status})`);
    return res.json();
  }

  /** GET /v2/{name}/manifests/{reference} -> { manifest, digest } */
  async getManifest(name, reference) {
    const url = `${this.baseUrl}/${this._repoPath(name)}/manifests/${this._refPath(reference)}`;
    const res = await this._fetchWithRetry(url, {
      method: 'GET',
      headers: this._headers({
        'Accept': 'application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json',
      }),
    });
    if (!res.ok) throw new Error(`Get manifest failed (${res.status})`);
    const body = await res.json();
    const digest = res.headers.get('Docker-Content-Digest') || `sha256:unknown`;
    return { manifest: body, digest };
  }

  /** DELETE /v2/{name}/manifests/{reference} -> 202 Accepted */
  async deleteManifest(name, reference) {
    const url = `${this.baseUrl}/${this._repoPath(name)}/manifests/${this._refPath(reference)}`;
    const res = await this._fetchWithRetry(url, { method: 'DELETE', headers: this._headers() });
    if (!(res.status === 202 || res.status === 200 || res.status === 204)) {
      const t = await res.text().catch(() => '');
      throw new Error(`Delete manifest failed (${res.status}): ${t}`);
    }
    return res;
  }

  /** GET manifest by tag then PUT it to a new tag (copy/rename tag). Returns new digest. */
  async copyManifest(name, srcTag, dstTag) {
    const m = await this.getManifest(name, srcTag);
    const manifestBytes = new TextEncoder().encode(JSON.stringify(m.manifest));
    const res = await this._putManifest(name, dstTag, manifestBytes);
    const digest = res.headers.get('Docker-Content-Digest') || m.digest;
    return { digest };
  }

  /** GET /v2/{name}/blobs/{digest} -> config JSON (for build info) */
  async getConfig(name, digest) {
    const ref = digest.startsWith('sha256:') ? digest : `sha256:${digest}`;
    const url = `${this.baseUrl}/${this._repoPath(name)}/blobs/${this._refPath(ref)}`;
    const res = await this._fetchWithRetry(url, { method: 'GET', headers: this._headers() });
    if (!res.ok) throw new Error(`Get config failed (${res.status})`);
    return res.json();
  }

  /** HEAD /v2/{name}/blobs/{digest} -> { exists, size, contentType } */
  async getBlobInfo(name, digest) {
    const ref = digest.startsWith('sha256:') ? digest : `sha256:${digest}`;
    const url = `${this.baseUrl}/${this._repoPath(name)}/blobs/${this._refPath(ref)}`;
    const res = await fetch(url, { method: 'HEAD', headers: this._headers(), signal: this.abortSignal });
    if (res.status === 404) return { exists: false };
    if (!res.ok) throw new Error(`Blob info failed (${res.status})`);
    return {
      exists: true,
      size: Number(res.headers.get('Content-Length') || 0),
      contentType: res.headers.get('Content-Type') || 'application/octet-stream',
    };
  }

  // ---------- tar parsing (docker-archive) ----------

  async _indexTar(file) {
    const map = new Map();
    let offset = 0;
    const size = file.size;
    const decoder = new TextDecoder('utf-8');
    while (offset + 512 <= size) {
      const headerBuf = await file.slice(offset, offset + 512).arrayBuffer();
      const header = new Uint8Array(headerBuf);
      if (this._isZeroBlock(header)) { offset += 512; continue; }

      const name = this._parseTarString(decoder, header, 0, 100);
      const prefix = this._parseTarString(decoder, header, 345, 155);
      const fullName = (prefix ? prefix + '/' : '') + name;
      // Use the header parser so GNU base-256 sizes (>8 GB layers) are handled.
      const fileSize = this._parseTarSizeFromHeader(header);
      const typeFlag = String.fromCharCode(header[156] || 48);

      const dataOffset = offset + 512;
      if (fullName && typeFlag !== '5') {
        const clean = fullName.replace(/^\.\//, '');
        if (clean) map.set(clean, { offset: dataOffset, size: fileSize });
      }

      const padded = Math.ceil(fileSize / 512) * 512;
      offset = dataOffset + padded;
      if (fileSize === 0 && !name) break;
    }
    return map;
  }

  _isZeroBlock(buf) {
    for (let i = 0; i < 512; i++) if (buf[i] !== 0) return false;
    return true;
  }

  /** 判断一个 512 字节块是否像 tar 头 (ustar 魔数 或 名字字段可打印).
   *  用于多成员 tar 探测: 零块后若跟的是有效头 → 下一成员, 继续走. */
  _looksLikeTarHeader(buf) {
    // ustar 魔数 "ustar" 在偏移 257-261
    if (buf[257] === 0x75 && buf[258] === 0x73 && buf[259] === 0x74 &&
        buf[260] === 0x61 && buf[261] === 0x72) return true;
    for (let i = 0; i < 100; i++) {
      const b = buf[i];
      if (b === 0) break;
      if (b < 0x20 || b > 0x7e) return false;
    }
    return true;
  }

  _parseTarString(decoder, buf, start, len) {
    let end = start;
    const max = start + len;
    while (end < max && buf[end] !== 0) end++;
    return decoder.decode(buf.subarray(start, end)).trim();
  }

  async _readEntryText(file, entry) {
    const buf = await this._readEntryBytes(file, entry);
    return new TextDecoder('utf-8').decode(buf);
  }

  async _readEntryBytes(file, entry) {
    return await file.slice(entry.offset, entry.offset + entry.size).arrayBuffer();
  }

  // ---------- multi-core compression (Web Worker pool) ----------

  /** Lazy-init a worker pool of size parallelism. Each worker gzips+digests one layer.
   *  Uses inline worker via URL.createObjectURL (no external file, works offline). */
  _ensureWorkers() {
    if (this._workers) return;
    const code = [
      "self.onmessage = async function(e){",
      "  const { id, chunks } = e.data;",
      "  try {",
      "    // chunks: 主线程分块读的多块 ArrayBuffer, 逐块写入 CompressionStream;",
      "    // 不整层拼接 —— 拼接会额外占用一整层内存 (大层可达数百 MB), 加剧 GC/换页。",
      "    const cs = new CompressionStream('gzip');",
      "    const wr = cs.writable.getWriter(); const rd = cs.readable.getReader(); const out=[];",
      "    const consume = (async()=>{ while(true){ const {done,value}=await rd.read(); if(done)break; out.push(value); } })();",
      "    for(const c of chunks){ await wr.write(new Uint8Array(c)); }",
      "    await wr.close(); await consume;",
      "    const ctotal=out.reduce((a,b)=>a+b.byteLength,0); const c=new Uint8Array(ctotal); let o2=0;",
      "    for(const x of out){ c.set(x,o2); o2+=x.byteLength; }",
      "    const h=new Uint8Array(await crypto.subtle.digest('SHA-256', c.buffer));",
      "    let hex=''; for(const b of h) hex+=b.toString(16).padStart(2,'0');",
      "    self.postMessage({ id, digest:'sha256:'+hex, compressed:c }, [c.buffer]);",
      "  } catch(err){ self.postMessage({ id, error:String(err && err.message || err) }); }",
      "};",
    ].join('\n');
    const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    this._workers = Array.from({ length: this.compressWorkers }, () => { const w = new Worker(url); w.busy = false; return w; });
    this._workerFree = this._workers.length;
  }

  /** 分块压缩: chunks 是主线程按块切的 Uint8Array[] (也兼容 ArrayBuffer[])。
   *  Worker 拼接压缩。返回 {digest, compressed} 或 null。 */
  _poolGzipChunks(chunks) {
    if (typeof Worker === 'undefined' || typeof crypto === 'undefined' || !crypto.subtle) return Promise.resolve(null);
    if (this.abortSignal?.aborted) return Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    this._ensureWorkers();
    // 取底层 ArrayBuffer 做 transfer: Uint8Array 用 .buffer; 已是 ArrayBuffer 则原样使用。
    const bufs = chunks.map((c) => (c instanceof Uint8Array ? c.buffer : c));
    return new Promise((resolve, reject) => {
      this._workerQueue.push({ chunks: bufs, transfer: bufs, resolve, reject });
      this._pumpWorkerPool();
    });
  }

  /** Run gzip+digest for a raw layer ArrayBuffer in the worker pool (N workers = N cores).
   *  Returns { digest, compressed } or null (fallback to single-thread). */
  _poolGzipAndDigest(raw) {
    if (typeof Worker === 'undefined' || typeof crypto === 'undefined' || !crypto.subtle) return Promise.resolve(null);
    this._ensureWorkers();
    const buf = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength); // detached
    return this._poolGzipBuffer(buf);
  }

  /** 同 _poolGzipAndDigest, 但 buf 已是独立 ArrayBuffer (直接 transfer, 免主线程拷贝)。
   *  流水线路径用: 层字节刚缓冲出来就 transfer 给 Worker。 */
  _poolGzipBuffer(buf) {
    if (typeof Worker === 'undefined' || typeof crypto === 'undefined' || !crypto.subtle) return Promise.resolve(null);
    if (this.abortSignal?.aborted) return Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    this._ensureWorkers();
    return new Promise((resolve, reject) => {
      const job = { chunks: [buf], transfer: [buf], resolve, reject };
      this._workerQueue.push(job);
      this._pumpWorkerPool();
    });
  }

  _pumpWorkerPool() {
    for (const w of this._workers) {
      if (w.busy) continue;
      const job = this._workerQueue.shift();
      if (!job) break;
      w.busy = true;
      w._job = job; // 在途任务 (abort 时 reject 用)
      const myResolve = job.resolve;
      const myReject = job.reject;
      w.onmessage = (e) => {
        const d = e.data;
        w.busy = false;
        w.onmessage = null;
        w._job = null;
        myResolve(d && !d.error ? { digest: d.digest, compressed: d.compressed } : null);
        this._pumpWorkerPool(); // free this worker -> next job
      };
      w.onerror = (e) => {
        w.busy = false;
        w.onmessage = null;
        w.onerror = null;
        w._job = null;
        myReject(new Error('Worker error: ' + (e && e.message || 'unknown')));
      };
      const id = (w._id = (w._id || 0) + 1);
      w.postMessage({ id, chunks: job.chunks }, job.transfer || []);
    }
  }

  /** 打开一个流式 gzip 控制器: 独占一个 Worker, 逐块喂入数据 (有背压)。
   *  与整层缓冲 (_poolGzipChunks) 的区别: 主线程峰值只有单块 (8MB), 不随层大小增长,
   *  避免大层一次分配 384MB 触发 GC 长任务。Worker 不可用/单核时返回 null 走回退路径。 */
  async _openGzipStream() {
    if (this.compressWorkers <= 1 || typeof Worker === 'undefined' || typeof crypto === 'undefined' || !crypto.subtle) return null;
    if (this.abortSignal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
    if (!this._compressSem) this._compressSem = new _Semaphore(this.compressWorkers);
    const sem = this._compressSem;
    return new Promise((resolve, reject) => {
      sem.run(() => new Promise((release) => {
        if (this.abortSignal?.aborted) {
          release();
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          return;
        }
        resolve(this._createGzipStream(release));
      })).catch(reject);
    });
  }

  /** 流式压缩 Worker: 接收 {init} -> {chunk,seq}* -> {end}, 每块处理完回 ack (背压),
   *  结束时回传 {digest, compressed}。 */
  _createGzipStream(release) {
    if (!this._swUrl) {
      const code = [
        "let st=null;",
        "self.onmessage=async function(e){",
        "  const d=e.data;",
        "  try{",
        "    if(d.init){",
        "      const cs=new CompressionStream('gzip');",
        "      st={ w:cs.writable.getWriter(), out:[], reading:null };",
        "      const rd=cs.readable.getReader();",
        "      st.reading=(async()=>{ while(true){ const {done,value}=await rd.read(); if(done)break; st.out.push(value); } })();",
        "      return;",
        "    }",
        "    if(d.chunk){",
        "      const u=d.chunk instanceof Uint8Array?d.chunk:new Uint8Array(d.chunk);",
        "      await st.w.write(u);",
        "      self.postMessage({ ack:d.seq });",
        "      return;",
        "    }",
        "    if(d.end){",
        "      await st.w.close(); await st.reading;",
        "      const total=st.out.reduce((a,b)=>a+b.byteLength,0); const c=new Uint8Array(total); let o=0;",
        "      for(const x of st.out){ c.set(x,o); o+=x.byteLength; }",
        "      const h=new Uint8Array(await crypto.subtle.digest('SHA-256', c.buffer));",
        "      let hex=''; for(const b of h) hex+=b.toString(16).padStart(2,'0');",
        "      self.postMessage({ digest:'sha256:'+hex, compressed:c }, [c.buffer]); st=null;",
        "    }",
        "  }catch(err){ self.postMessage({ error:String(err&&err.message||err) }); }",
        "};",
      ].join('\n');
      this._swUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    }
    const w = new Worker(this._swUrl);
    let seq = 0, closed = false;
    const pending = new Map();
    const abortErr = () => Object.assign(new Error('Aborted'), { name: 'AbortError' });
    const failAll = (err) => {
      for (const p of pending.values()) { try { p.reject(err); } catch { /* ignore */ } }
      pending.clear();
    };
    const onAbort = () => { failAll(abortErr()); cleanup(); };
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (this.abortSignal) this.abortSignal.removeEventListener('abort', onAbort);
      try { w.terminate(); } catch { /* already gone */ }
      release();
    };
    if (this.abortSignal) this.abortSignal.addEventListener('abort', onAbort, { once: true });
    w.onmessage = (e) => {
      const d = e.data || {};
      if (d.ack != null) {
        const p = pending.get(d.ack);
        if (p) { pending.delete(d.ack); p.resolve(); }
        return;
      }
      if (d.error) { failAll(new Error(d.error)); cleanup(); return; }
      if (d.compressed) {
        const p = pending.get('end');
        if (p) { pending.delete('end'); p.resolve(d); }
        cleanup();
      }
    };
    w.onerror = (e) => { failAll(new Error('Worker error: ' + ((e && e.message) || 'unknown'))); cleanup(); };
    w.postMessage({ init: true });
    return {
      push(chunk) {
        if (closed) return Promise.reject(abortErr());
        const s = ++seq;
        return new Promise((res, rej) => {
          pending.set(s, { resolve: res, reject: rej });
          w.postMessage({ chunk, seq: s }, [chunk.buffer]);
        });
      },
      finish() {
        if (closed) return Promise.reject(abortErr());
        return new Promise((res, rej) => {
          pending.set('end', { resolve: res, reject: rej });
          w.postMessage({ end: true });
        });
      },
      cancel(err) {
        if (closed) return;
        failAll(err || abortErr());
        cleanup();
      },
    };
  }

  /** 中止: reject 所有排队/在途的压缩任务并 terminate 全部 worker。
   *  取消上传时调用, 让"压缩中"的层立即失败, 而不是等压缩跑完 (大层可达 30s+)。 */
  _abortWorkers() {
    if (!this._workers) return;
    const err = Object.assign(new Error('Aborted'), { name: 'AbortError' });
    for (const job of this._workerQueue) { if (job.reject) job.reject(err); }
    this._workerQueue.length = 0;
    for (const w of this._workers) {
      if (w._job && w._job.reject) w._job.reject(err);
      w._job = null;
      try { w.terminate(); } catch { /* already terminated */ }
    }
    this._workers = null; // 每个上传独立 OciClient, 终止后不复用
  }

  /** 一个在 abort 时 reject 的 promise; 无 signal 时永不 settle。
   *  用于和"等 job 完成"竞速, 让取消立即抛出而不是等压缩/上传跑完。 */
  _abortPromise() {
    if (!this.abortSignal) return new Promise(() => {});
    if (this.abortSignal.aborted) {
      return Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    }
    return new Promise((_, rej) => {
      this.abortSignal.addEventListener('abort', () => {
        rej(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      }, { once: true });
    });
  }

  // ---------- compression + digest (streaming, memory-safe) ----------

  async _gzipAndDigest(file, entry, onBytes) {
    // 多核 Worker 路径: 分块读 entry (64MB/块) 逐块喂 Worker, 主线程 raw 峰值降到 64MB
    // (而非整层), 避免大镜像 (如 10GB 层) 爆主线程内存。
    if (this.compressWorkers > 1 && typeof Worker !== 'undefined' && typeof crypto !== 'undefined' && crypto.subtle) {
      const CHUNK = 64 * 1024 * 1024;
      const chunks = [];
      for (let off = 0; off < entry.size; off += CHUNK) {
        const len = Math.min(CHUNK, entry.size - off);
        const buf = new Uint8Array(await file.slice(entry.offset + off, entry.offset + off + len).arrayBuffer());
        chunks.push(buf);
      }
      const res = await this._poolGzipChunks(chunks);
      if (res && res.compressed) {
        const blob = new Blob([res.compressed]);
        onBytes && onBytes(blob.size);
        return { blob, digest: res.digest, size: blob.size };
      }
    }
    const source = file.slice(entry.offset, entry.offset + entry.size);
    const compressedStream = source.stream().pipeThrough(new CompressionStream('gzip'));

    const hasher = new Sha256();
    const parts = [];
    let total = 0;

    const reader = compressedStream.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      hasher.update(value);
      parts.push(value);
      total += value.byteLength;
      if (onBytes) onBytes(total);
    }
    const digest = hasher.hex();
    const blob = new Blob(parts, { type: 'application/octet-stream' });
    return { digest, size: total, blob };
  }

  /** 流水线路径: 原始层已在内存 (ArrayBuffer), 交 Worker 池并行压缩 (compressWorkers 核)。
   *  返回 {blob, digest, size}; Worker 不可用时回退主线程单线程压缩。 */
  async _gzipAndDigestBuffer(raw, onBytes) {
    if (this.compressWorkers > 1 && typeof Worker !== 'undefined' && typeof crypto !== 'undefined' && crypto.subtle) {
      const res = await this._poolGzipBuffer(raw);
      if (res && res.compressed) {
        const blob = new Blob([res.compressed]);
        if (onBytes) onBytes(blob.size);
        return { blob, digest: res.digest, size: blob.size };
      }
    }
    // 回退: 主线程单线程压缩
    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    writer.write(new Uint8Array(raw));
    writer.close();
    const reader = cs.readable.getReader();
    const hasher = new Sha256();
    const parts = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      hasher.update(value);
      parts.push(value);
      total += value.byteLength;
      if (onBytes) onBytes(total);
    }
    const digest = `sha256:${hasher.hex()}`;
    const blob = new Blob(parts, { type: 'application/octet-stream' });
    return { blob, digest, size: total };
  }

  /** 分块版 _gzipAndDigestBuffer: chunks 是主线程按块切的 Uint8Array[]。
   *  目的: 避免 takeBuffer 的整层 (可达 2GB) 一次性主线程 memcpy 卡顿 —— 主线程只做分块拷贝
   *  (块间有 await, 事件循环能呼吸), 拼接+压缩+哈希全在 Worker 池里做。
   *  Worker 不可用时回退主线程 (逐块喂 CompressionStream, 不拼接)。 */
  async _gzipAndDigestChunks(chunks, onBytes) {
    if (this.compressWorkers > 1 && typeof Worker !== 'undefined' && typeof crypto !== 'undefined' && crypto.subtle) {
      const res = await this._poolGzipChunks(chunks);
      if (res && res.compressed) {
        const blob = new Blob([res.compressed]);
        if (onBytes) onBytes(blob.size);
        return { blob, digest: res.digest, size: blob.size };
      }
    }
    // 回退: 主线程逐块喂 CompressionStream (不拼接, 避免整层 memcpy)
    // 若 Worker 已收到 transfer 后报错, 块已被 detach (byteLength=0), 无法回退 -> 明确报错
    for (const c of chunks) {
      if (c.byteLength === 0) throw new Error('压缩 Worker 失败且原始数据已转移, 无法回退主线程, 请重试上传');
    }
    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    const reader = cs.readable.getReader();
    const hasher = new Sha256();
    const parts = [];
    let total = 0;
    const consume = (async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        hasher.update(value);
        parts.push(value);
        total += value.byteLength;
        if (onBytes) onBytes(total);
      }
    })();
    for (const c of chunks) {
      await writer.write(new Uint8Array(c));
    }
    await writer.close();
    await consume;
    const digest = `sha256:${hasher.hex()}`;
    const blob = new Blob(parts, { type: 'application/octet-stream' });
    return { blob, digest, size: total };
  }

  // ---------- crypto helpers ----------

  async _sha256Hex(arrayBufferOrUint8) {
    const buf = arrayBufferOrUint8 instanceof Uint8Array
      ? arrayBufferOrUint8.buffer.slice(arrayBufferOrUint8.byteOffset, arrayBufferOrUint8.byteOffset + arrayBufferOrUint8.byteLength)
      : arrayBufferOrUint8;
    // Web Crypto (crypto.subtle) is only available in secure contexts (https / localhost).
    // Plain-HTTP LAN deployments (e.g. http://10.x.x.x:8081) don't have it -> fall back to
    // the built-in pure-JS SHA-256 so uploads still work.
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      const hash = await crypto.subtle.digest('SHA-256', buf);
      return this._hex(new Uint8Array(hash));
    }
    const hasher = new Sha256();
    hasher.update(new Uint8Array(buf));
    return hasher.hex();
  }

  _hex(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
    return out;
  }

  _sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
}

// ---------- Streaming helpers for .tar.gz uploads ----------

/**
 * Buffered reader over a decompressed byte stream. Supports exact reads, peeking
 * and chunked iteration while keeping memory bounded to the stream's own chunks.
 */
/** 简单并发限制器: 最多 limit 个 fn() 并行, 其余排队。 */
class _Semaphore {
  constructor(limit) {
    this.limit = Math.max(1, limit | 0);
    this.active = 0;
    this.queue = [];
  }
  async run(fn) {
    if (this.active >= this.limit) {
      await new Promise((r) => this.queue.push(r));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

class _ByteStream {
  constructor(stream, abortSignal = null) {
    this.reader = stream.getReader();
    this.chunks = [];   // unconsumed Uint8Array views
    this.length = 0;    // total unconsumed bytes
    this.eof = false;
    this.abortSignal = abortSignal;
  }

  async _pull() {
    if (this.eof) return false;
    if (this.abortSignal && this.abortSignal.aborted) throw new DOMException('Aborted', 'AbortError');
    const { done, value } = await this.reader.read();
    if (done) { this.eof = true; return false; }
    // 诊断: 解压流可能一次吐出超大块 (高压缩比文件), 会造成主线程大分配/GC 卡顿
    if (value.byteLength > 4 * 1024 * 1024) console.log('[pull] big', Math.round(value.byteLength / 1048576) + 'MB');
    this.chunks.push(value);
    this.length += value.byteLength;
    return true;
  }

  async _ensure(n) {
    while (this.length < n) {
      if (!(await this._pull())) return false;
    }
    return true;
  }

  /** View of the first `n` bytes (copy only when they span multiple chunks). */
  _view(n) {
    const first = this.chunks[0];
    if (first && first.byteLength >= n) return first.subarray(0, n);
    const out = new Uint8Array(n);
    let o = 0;
    for (const c of this.chunks) {
      const take = Math.min(c.byteLength, n - o);
      out.set(c.subarray(0, take), o);
      o += take;
      if (o >= n) break;
    }
    return out;
  }

  _drop(n) {
    let remaining = n;
    while (remaining > 0) {
      const c = this.chunks[0];
      if (c.byteLength <= remaining) {
        this.chunks.shift();
        remaining -= c.byteLength;
      } else {
        this.chunks[0] = c.subarray(remaining);
        remaining = 0;
      }
    }
    this.length -= n;
  }

  async peek(n) {
    if (!(await this._ensure(n))) return this._view(this.length);
    return this._view(n);
  }

  async readExact(n) {
    if (!(await this._ensure(n))) {
      throw new Error(`Unexpected EOF: need ${n} bytes, got ${this.length}`);
    }
    const v = this._view(n);
    this._drop(n);
    return v;
  }

  /** Yield up to `n` bytes in bounded chunks (default 4 MiB).
   *  零拷贝: 直接交出底层流的分块 (不足 chunkLimit 也可以), 只有跨越"层末尾"时才切 subarray。
   *  旧实现每次把多块拼成新的 4MB 缓冲 —— 3GB 层会分配 3GB 垃圾, 触发 3s+ 的 GC 长任务。 */
  async *take(n, chunkLimit = 4 * 1024 * 1024) {
    let remaining = n;
    while (remaining > 0) {
      if (this.length === 0) {
        if (!(await this._pull())) throw new Error('Unexpected EOF while reading entry data');
      }
      const take = Math.min(remaining, chunkLimit, this.length);
      const first = this.chunks[0];
      let v;
      if (first.byteLength <= take) {
        v = first; // 整块直接交出, 零拷贝
        this._drop(first.byteLength);
      } else {
        v = first.subarray(0, take); // 只取需要的前缀, 剩余下次继续
        this._drop(take);
      }
      remaining -= v.byteLength;
      yield v;
    }
  }

  async skip(n) {
    let remaining = n;
    while (remaining > 0) {
      if (this.length === 0) {
        if (!(await this._pull())) return;
      }
      const take = Math.min(remaining, this.length);
      this._drop(take);
      remaining -= take;
    }
  }

  /** 读满 n 字节到独立 ArrayBuffer (流水线缓冲小层用; 必须拷贝,
   *  不能返回 chunk 的 subarray —— postMessage transfer 会 detach 整个底层 buffer)。 */
  async takeBuffer(n) {
    if (!(await this._ensure(n))) {
      throw new Error(`Unexpected EOF: need ${n} bytes, got ${this.length}`);
    }
    const v = this._view(n);
    this._drop(n);
    const out = new Uint8Array(n);
    out.set(v);
    return out.buffer;
  }

  /** 分块读满 n 字节, 返回独立 Uint8Array[] (每块 chunkSize, 可 transfer 给 Worker)。
   *  与 takeBuffer 的区别: 按 chunkSize 切片、块间让出宏任务 (setTimeout 0),
   *  事件循环能渲染/处理在途 fetch 响应 —— 避免整层一次性主线程 memcpy 冻住页面。
   *  8MB/块: 单次主线程拷贝 ~10-30ms (低于 50ms 长任务阈值), 内存紧张时换页退化也更温和。
   *  直接从 this.chunks 拷入输出缓冲 (单次拷贝), 不再经 _view (那会先拼一份再 set 一份 = 双倍拷贝)。
   *  块间让出用 _yieldToEventLoop (MessageChannel), 而非 setTimeout(0) —— 后者在
   *  隐藏/被遮挡标签页会被钳制到 1s, 一层 23 块就变成 23s。
   *  注意: 必须返回 Uint8Array (而非 ArrayBuffer) —— _poolGzipChunks 用 c.buffer
   *  取底层 ArrayBuffer 做 transfer; ArrayBuffer 本身没有 .buffer, 会导致 transfer
   *  列表非法、每次并行压缩都抛错 (历史 bug: 所有 "并行上传" 层失败)。 */
  async takeChunked(n, chunkSize = 8 * 1024 * 1024) {
    const out = [];
    let remaining = n;
    while (remaining > 0) {
      if (this.abortSignal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const take = Math.min(remaining, chunkSize);
      if (!(await this._ensure(take))) {
        throw new Error(`Unexpected EOF: need ${n} bytes, got ${n - remaining + this.length}`);
      }
      const buf = new Uint8Array(take);
      // 直接从 chunks 拷入 buf (单次拷贝; _ensure 已保证 length >= take)
      let o = 0;
      for (const c of this.chunks) {
        if (o >= take) break;
        const need = take - o;
        if (c.byteLength <= need) { buf.set(c, o); o += c.byteLength; }
        else { buf.set(c.subarray(0, need), o); o += need; }
      }
      this._drop(take);
      out.push(buf);
      remaining -= take;
      if (remaining > 0) await _yieldToEventLoop(); // 让出事件循环 (不受定时器钳制)
    }
    return out;
  }
}

/**
 * Incremental blob upload sink: hashes every byte, buffers into registry-sized
 * chunks and PATCHes them as they fill. Memory = one chunk (plus stream buffers).
 */
class _BlobSink {
  constructor(client, name, knownDigest, contentType) {
    this.client = client;
    this.name = name;
    this.knownDigest = knownDigest;
    this.contentType = contentType;
    this._hashWorker = null;
    this.buf = new Uint8Array(client.chunkSize);
    this.bufLen = 0;
    this.offset = 0;
    this.total = 0;
    this.location = null;
  }

  async start() {
    this._hashWorker = new HashWorker();
    this.location = await this.client._initiateUpload(this.name);
  }

  async write(chunk) {
    this.total += chunk.byteLength;
    let off = 0;
    while (off < chunk.byteLength) {
      const take = Math.min(chunk.byteLength - off, this.buf.byteLength - this.bufLen);
      this.buf.set(chunk.subarray(off, off + take), this.bufLen);
      this.bufLen += take;
      off += take;
      if (this.bufLen === this.buf.byteLength) await this._flush();
    }
  }

  async _flush() {
    if (this.bufLen === 0) return;
    const start = this.offset;
    const end = start + this.bufLen;
    // 哈希: 把即将上传的这块 (与上传字节完全一致, 顺序一致) 喂给后台 Worker, 主线程不碰
    this._hashWorker.update(this.buf.subarray(0, this.bufLen));
    this.location = await this.client._patchChunkWithRetry(
      this.location, this.buf.subarray(0, this.bufLen), start, end, -1,
    );
    this.offset = end;
    this.bufLen = 0;
  }

  async finish() {
    try {
      await this._flush();
      const digest = `sha256:${await this._hashWorker.finish()}`;
      if (this.knownDigest && this.knownDigest !== digest) {
        throw new Error(`Layer digest mismatch: expected ${this.knownDigest}, got ${digest}`);
      }
      await this.client._putUpload(this.location, digest, null, this.contentType);
      return { digest, size: this.total };
    } finally {
      this._hashWorker.terminate();
    }
  }
}

// ---------- Minimal incremental SHA-256 (for streaming layer digesting) ----------
// crypto.subtle.digest is one-shot; for large compressed streams we hash incrementally.
class Sha256 {
  constructor() {
    this.h = new Uint32Array([
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);
    this.k = Sha256.K;
    this.buffer = new Uint8Array(64);
    this.bufLen = 0;
    this.totalLen = 0;
  }

  update(data) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    this.totalLen += bytes.length;
    let off = 0;
    if (this.bufLen > 0) {
      const toCopy = Math.min(64 - this.bufLen, bytes.length);
      this.buffer.set(bytes.subarray(0, toCopy), this.bufLen);
      this.bufLen += toCopy;
      off += toCopy;
      if (this.bufLen === 64) { this._block(this.buffer); this.bufLen = 0; }
    }
    while (off + 64 <= bytes.length) {
      this._block(bytes.subarray(off, off + 64));
      off += 64;
    }
    if (off < bytes.length) {
      const rem = bytes.subarray(off);
      this.buffer.set(rem, 0);
      this.bufLen = rem.length;
    }
  }

  hex() {
    const totalBitsHi = Math.floor((this.totalLen * 8) / 0x100000000);
    const totalBitsLo = (this.totalLen * 8) >>> 0;
    const pad = new Uint8Array(64);
    pad[0] = 0x80;
    const rem = this.bufLen;
    if (rem < 56) {
      this.update(pad.subarray(0, 56 - rem));
    } else {
      this.update(pad.subarray(0, 64 - rem));
      this.update(new Uint8Array(56));
    }
    const lenBuf = new Uint8Array(8);
    const dv = new DataView(lenBuf.buffer);
    dv.setUint32(0, totalBitsHi, false);
    dv.setUint32(4, totalBitsLo, false);
    this.buffer.set(lenBuf, 56);
    this._block(this.buffer);
    this.bufLen = 0;

    let out = '';
    for (let i = 0; i < 8; i++) out += (this.h[i] >>> 0).toString(16).padStart(8, '0');
    return out;
  }

  _block(msg) {
    const w = Sha256._w;
    const k = this.k;
    for (let i = 0; i < 16; i++) {
      const j = i * 4;
      w[i] = ((msg[j] << 24) | (msg[j + 1] << 16) | (msg[j + 2] << 8) | (msg[j + 3])) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = this._rotr(w[i - 15], 7) ^ this._rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = this._rotr(w[i - 2], 17) ^ this._rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = this.h[0], b = this.h[1], c = this.h[2], d = this.h[3];
    let e = this.h[4], f = this.h[5], g = this.h[6], hh = this.h[7];
    for (let i = 0; i < 64; i++) {
      const S1 = this._rotr(e, 6) ^ this._rotr(e, 11) ^ this._rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + k[i] + w[i]) >>> 0;
      const S0 = this._rotr(a, 2) ^ this._rotr(a, 13) ^ this._rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    this.h[0] = (this.h[0] + a) >>> 0;
    this.h[1] = (this.h[1] + b) >>> 0;
    this.h[2] = (this.h[2] + c) >>> 0;
    this.h[3] = (this.h[3] + d) >>> 0;
    this.h[4] = (this.h[4] + e) >>> 0;
    this.h[5] = (this.h[5] + f) >>> 0;
    this.h[6] = (this.h[6] + g) >>> 0;
    this.h[7] = (this.h[7] + hh) >>> 0;
  }

  _rotr(x, n) { return ((x >>> n) | (x << (32 - n))) >>> 0; }
}
Sha256.K = new Uint32Array([
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2,
]);
Sha256._w = new Uint32Array(64);

// ---------- 后台增量 SHA-256 (把主线程的 JS 哈希挪走) ----------
// 串行大层路径 (_BlobSink / _compressLayerToBlob) 原来在主线程逐块算 JS SHA-256,
// 占满主线程 → 页面卡 + 拖慢 fetch 管道。这里把哈希丢给 hash.worker.js:
//   update(chunk)  拷贝一块 transfer 给 Worker (顺序累加)
//   finish()       取回最终 hex
// Worker 不可用时回退主线程 Sha256 (保证功能不丢)。
class HashWorker {
  constructor() {
    this.id = Math.random().toString(36).slice(2);
    this._fallback = null;
    this._error = null;
    try {
      this.worker = new Worker(new URL('./hash.worker.js', import.meta.url), { type: 'module' });
      this.worker.addEventListener('error', () => { this._error = new Error('hash worker error'); });
    } catch (err) {
      this.worker = null;
      this._fallback = new Sha256(); // Worker API 不可用 -> 主线程回退
    }
  }
  update(chunk) {
    if (this._fallback) { this._fallback.update(chunk); return; }
    const copy = new Uint8Array(chunk); // 独立副本, transfer 后主线程不再持有
    this.worker.postMessage({ id: this.id, data: copy.buffer }, [copy.buffer]);
  }
  finish() {
    if (this._fallback) return Promise.resolve(this._fallback.hex());
    if (this._error) return Promise.reject(this._error);
    return new Promise((resolve, reject) => {
      const onMsg = (e) => {
        if (e.data.id !== this.id) return;
        this.worker.removeEventListener('message', onMsg);
        resolve(e.data.hex);
      };
      this.worker.addEventListener('message', onMsg);
      this.worker.postMessage({ id: this.id, finish: true });
      if (this._error) { this.worker.removeEventListener('message', onMsg); reject(this._error); }
    });
  }
  terminate() { if (this.worker) { try { this.worker.terminate(); } catch {} } }
}
