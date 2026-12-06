// scan.worker.js
// 后台线程做 pass-1 扫描: 解压 gzip + 遍历 tar + 抓小 JSON 元数据。
// 目的: 把 ~25GB 的解压从主线程挪走, 页面不再卡死 (可正常滑动)。
//
// 注意: 下面的 walk 逻辑 (ByteStream / walkAndScan / 零块探测 / looksLikeTarHeader)
// 是 src/ociClient.js 里 _walkTarStream + _scanGzipMetadata 的独立副本。
// 改 walk 逻辑时两边要同步 (尤其零块探测 / looksLikeTarHeader / isMeta 规则)。

class ByteStream {
  constructor(stream) {
    this.reader = stream.getReader();
    this.chunks = [];
    this.length = 0;
    this.eof = false;
  }
  async _pull() {
    if (this.eof) return false;
    const { done, value } = await this.reader.read();
    if (done) { this.eof = true; return false; }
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
  async readExact(n) {
    if (!(await this._ensure(n))) {
      throw new Error(`Unexpected EOF: need ${n} bytes, got ${this.length}`);
    }
    const v = this._view(n);
    this._drop(n);
    return v;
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
}

function isZeroBlock(buf) {
  for (let i = 0; i < 512; i++) if (buf[i] !== 0) return false;
  return true;
}
function looksLikeTarHeader(buf) {
  if (buf[257] === 0x75 && buf[258] === 0x73 && buf[259] === 0x74 &&
      buf[260] === 0x61 && buf[261] === 0x72) return true;
  for (let i = 0; i < 100; i++) {
    const b = buf[i];
    if (b === 0) break;
    if (b < 0x20 || b > 0x7e) return false;
  }
  return true;
}
function parseTarString(decoder, buf, start, len) {
  let end = start;
  const max = start + len;
  while (end < max && buf[end] !== 0) end++;
  return decoder.decode(buf.subarray(start, end)).trim();
}
function parseTarSizeFromHeader(h) {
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
// 与 ociClient.js _scanGzipMetadata 的 isMeta 规则保持一致
function isMetaEntry(name, size) {
  const small = size <= 16 * 1024 * 1024;
  return small && (
    name === 'manifest.json' ||
    name === 'index.json' ||
    name === 'oci-layout' ||
    /^[0-9a-f]{64}\.json$/.test(name) ||
    /^[0-9a-f]{64}\/json$/.test(name) ||
    name.startsWith('blobs/sha256/')
  );
}

async function walkAndScan(stream, onProgress) {
  const data = new ByteStream(stream);
  const decoder = new TextDecoder('utf-8');
  const entries = [];
  const raw = new Map();
  let count = 0;
  let decompressed = 0;
  let lastT = 0;
  const emit = () => {
    const now = Date.now();
    if (now - lastT > 250) { lastT = now; onProgress({ entries: count, decompressed }); }
  };
  let pending = null;
  while (true) {
    let header;
    if (pending) { header = pending; pending = null; }
    else {
      try { header = await data.readExact(512); }
      catch (err) { break; } // EOF
    }
    if (isZeroBlock(header)) {
      // 零块: 可能是真结束, 也可能是多成员 tar 的成员分隔 -> 向后探测
      let isEnd = false;
      while (true) {
        let probe;
        try { probe = await data.readExact(512); }
        catch (err) { isEnd = true; break; }
        if (isZeroBlock(probe)) continue;
        if (!looksLikeTarHeader(probe)) { isEnd = true; break; }
        pending = probe;
        break;
      }
      if (isEnd) break;
      continue;
    }
    count++;
    const name = parseTarString(decoder, header, 0, 100);
    const prefix = parseTarString(decoder, header, 345, 155);
    const fullName = ((prefix ? prefix + '/' : '') + name).replace(/^\.\//, '');
    const size = parseTarSizeFromHeader(header);
    const typeFlag = String.fromCharCode(header[156] || 48);
    const padded = Math.ceil(size / 512) * 512;
    decompressed += 512 + padded;
    emit();
    if (fullName && typeFlag !== '5') {
      entries.push(fullName);
      if (isMetaEntry(fullName, size)) {
        const v = await data.readExact(size);
        const copy = new Uint8Array(size);
        copy.set(v);
        raw.set(fullName, copy);
      } else {
        await data.skip(size);
      }
    } else {
      await data.skip(size);
    }
    await data.skip(padded - size);
  }
  return { entries, raw, count, decompressed };
}

self.onmessage = async (e) => {
  const { id, file } = e.data;
  try {
    const stream = file.stream().pipeThrough(new DecompressionStream('gzip'));
    const { entries, raw, count, decompressed } = await walkAndScan(stream, (p) => {
      self.postMessage({ id, type: 'progress', ...p });
    });
    const rawArr = [];
    for (const [k, v] of raw) rawArr.push([k, v]);
    // 不传全量 entries (可达 6.5 万条, ~2.6MB 结构化克隆, 内存紧张时主线程反序列化会卡):
    // 主线程只需 count + 前 20 条 (报错诊断用) + raw 元数据 (manifest/config/层 json)。
    self.postMessage({ id, type: 'done', count, first20: entries.slice(0, 20), raw: rawArr, decompressed }, rawArr.map(([, v]) => v.buffer));
  } catch (err) {
    console.error('[scan.worker] error:', String((err && err.message) || err));
    self.postMessage({ id, type: 'error', error: String((err && err.message) || err) });
  }
};
