// hash.worker.js
// 后台线程做增量 SHA-256: 主线程把每块 transfer 过来, Worker 累加, finish 时返回 hex。
// 目的: 把串行大层路径 (_BlobSink / _compressLayerToBlob) 的 JS SHA-256 从主线程挪走,
//       页面不卡 + 不拖慢 fetch 管道 (主线程腾出来处理在途 PATCH 响应)。
//
// 注意: 下面的 Sha256 是 src/ociClient.js 里 Sha256 类的独立副本。
//       改哈希逻辑 (update/_block/hex/K/_w) 两边要同步, 否则 digest 会不一致。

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

// 一个 Worker 实例服务一个层: 顺序收块累加, finish 时返回 hex 并复位 (可复用)。
let hasher = null;
self.onmessage = (e) => {
  const { id, data, finish } = e.data;
  if (!hasher) hasher = new Sha256();
  if (data) hasher.update(new Uint8Array(data));
  if (finish) {
    const hex = hasher.hex();
    hasher = null;
    self.postMessage({ id, hex });
  }
};
