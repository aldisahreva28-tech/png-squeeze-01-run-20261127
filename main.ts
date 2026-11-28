// PNG Squeeze — squeeze screenshots into the smallest PNG, losslessly.
//
// Strategy: decode the stored RGBA PNG, reduce the colour type (palette when at
// most 256 colours, grey / grey+alpha / RGB when the pixels allow it, a tRNS key
// when a single fully-transparent value is the only non-opaque colour), choose
// each row's PNG filter by brute force (the filter whose deflated row is
// smallest, measured against the previous 32 KiB as dictionary) and by the
// minimum-sum / fewest-pairs heuristics, screen every candidate with zlib
// level 6, and write the winner with zlib level 9. Deterministic: the work
// done is a fixed function of the input pixels only — no clock, no randomness.
//
// Node 22, built-in modules only, no network, no install.
import { inflateSync, deflateSync, createDeflate, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const W = 1280;
const H = 720;

// ---------------------------------------------------------------- PNG codec

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function pngOf(chunks) {
  let size = SIG.length;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0);
    out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2);
    out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decode any bit-depth-8, non-interlaced PNG of colour type 6 to raw RGBA. */
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIG.length;
  let width = 0;
  let height = 0;
  let colourType = 6;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      width = view.getUint32(at - len - 4);
      height = new DataView(data.buffer, data.byteOffset, 13).getUint32(4);
      colourType = data[9];
      if (colourType !== 6 || data[8] !== 8) throw new Error('input is not 8-bit colour type 6');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') break;
  }
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const stride = width * 4;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      rgba.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (i >= 4 ? rgba[o + i - 4] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (y > 0 ? rgba[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++)
        rgba[o + i] = raw[src + i] + (((i >= 4 ? rgba[o + i - 4] : 0) + (y > 0 ? rgba[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? rgba[o + i - 4] : 0;
        const b = y > 0 ? rgba[p + i] : 0;
        const c = y > 0 && i >= 4 ? rgba[p + i - 4] : 0;
        rgba[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- analysis

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

/** The one fully-transparent value the image may key by tRNS, or null. */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({
        colourType: 3,
        bpp: 1,
        samples: p.indices,
        plte: p.plte,
        trns: p.trns,
        filters: order === 'count' ? [0] : [0, 'minsum', 'brute'],
      });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// ---------------------------------------------------------------- filtering

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++)
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

/** Filter every row of `samples` by `choice` (a fixed type, 'minsum', 'pairs' or 'brute'). */
function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else
        cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- screening

const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

function screen(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, data, bytes };
      } else {
        spare = data;
      }
    }
  }
  return best;
}

/** Final deflate: try a few zlib settings on the winner's filtered data, keep the smallest. */
async function finalDeflate(data) {
  const tries = [
    { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
    { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
  ];
  let best = null;
  for (const opts of tries) {
    const z = deflateSync(data, opts);
    if (best === null || z.length < best.length) best = z;
  }
  // Block-split trials: a sync flush every 256 KiB restarts the Huffman
  // tables, which adapts them to regions whose statistics change abruptly
  // (a photo patch after text, say). One zlib stream throughout.
  for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
    const z = await deflateFlush(data, 262144, strategy);
    if (z.length < best.length) best = z;
  }
  return best;
}

/** zlib level 9 with a Z_SYNC_FLUSH every `chunkSize` bytes (one stream). */
function deflateFlush(data, chunkSize, strategy) {
  return new Promise((resolve, reject) => {
    const d = createDeflate({ level: 9, memLevel: 9, strategy });
    const parts = [];
    d.on('data', (c) => parts.push(c));
    d.on('error', reject);
    d.on('end', () => resolve(Buffer.concat(parts)));
    for (let at = 0; at < data.length; at += chunkSize) {
      d.write(data.subarray(at, Math.min(data.length, at + chunkSize)));
      if (at + chunkSize < data.length) d.flush(constants.Z_SYNC_FLUSH);
    }
    d.end();
  });
}

// ---------------------------------------------------------------- custom deflate
// A zopfli-style deflate written for this entry: hash-chain LZ77 with lazy
// matching (literal costs estimated from the block's byte frequencies),
// length-limited Huffman tables (heap tree + zlib-style overflow repair),
// dynamic-vs-fixed Huffman chosen per 256 KiB block by exact bit cost.
// It is tried beside zlib's level 9 and the smaller stream is kept, so it
// can only help. Deterministic: fixed chain depth and block size, no clock.

const DLEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const DLEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DDIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DDIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const DFIXED_LITLEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) DFIXED_LITLEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const DFIXED_DISTLEN = new Uint8Array(30).fill(5);

function dLenSymOf(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DLEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return 257 + lo;
}
function dDistSymOf(d) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DDIST_BASE[mid] <= d) lo = mid; else hi = mid - 1; }
  return lo;
}

class DBitWriter {
  constructor(cap) { this.buf = new Uint8Array(cap); this.pos = 0; this.bit = 0; this.acc = 0; }
  grow(n) { if (this.pos + n + 8 > this.buf.length) { const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n + 1024)); nb.set(this.buf.subarray(0, this.pos)); this.buf = nb; } }
  writeBits(value, len) {
    this.acc |= (value & ((1 << len) - 1)) << this.bit;
    this.bit += len;
    while (this.bit >= 8) { this.grow(1); this.buf[this.pos++] = this.acc & 0xff; this.acc >>>= 8; this.bit -= 8; }
  }
  align() { if (this.bit > 0) { this.grow(1); this.buf[this.pos++] = this.acc & 0xff; this.acc = 0; this.bit = 0; } }
  bytes() { return this.buf.subarray(0, this.pos); }
}

function dRevBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

function dHuffmanLengths(freq, maxLen) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  const heap = [];
  const cmp = (a, b) => (a.f - b.f) || (a.depth - b.depth);
  const push = (nd) => { heap.push(nd); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (cmp(heap[i], heap[p]) >= 0) break; [heap[i], heap[p]] = [heap[p], heap[i]]; i = p; } };
  const pop = () => {
    const top = heap[0]; const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last; let i = 0;
      for (;;) { const l = i * 2 + 1, r = l + 1; let m = i; if (l < heap.length && cmp(heap[l], heap[m]) < 0) m = l; if (r < heap.length && cmp(heap[r], heap[m]) < 0) m = r; if (m === i) break; [heap[i], heap[m]] = [heap[m], heap[i]]; i = m; }
    }
    return top;
  };
  const leaves = syms.map((s) => ({ f: freq[s], depth: 0, sym: s, left: null, right: null }));
  const internals = [];
  for (const nd of leaves) push(nd);
  while (heap.length > 1) {
    const a = pop(), b = pop();
    const par = { f: a.f + b.f, depth: Math.max(a.depth, b.depth) + 1, sym: -1, left: a, right: b };
    internals.push(par);
    push(par);
  }
  const root = heap[0];
  const depthOf = new Map();
  const stack = [[root, 0]];
  while (stack.length > 0) {
    const [nd, d] = stack.pop();
    depthOf.set(nd, d);
    if (nd.left !== null) { stack.push([nd.left, d + 1]); stack.push([nd.right, d + 1]); }
  }
  let overflow = 0;
  for (const nd of [...leaves, ...internals]) if (depthOf.get(nd) > maxLen) overflow++;
  const blCount = new Uint32Array(maxLen + 1);
  for (const lf of leaves) {
    const d = Math.min(depthOf.get(lf), maxLen);
    lf.len = d;
    blCount[d]++;
  }
  if (overflow > 0) {
    let guard = 0;
    while (overflow > 0 && guard++ < 100000) {
      let m = maxLen - 1;
      while (m >= 1 && blCount[m] === 0) m--;
      if (m < 1) break;
      blCount[m]--;
      blCount[m + 1] += 2;
      blCount[maxLen]--;
      overflow -= 2;
    }
    const order = [...leaves].sort((x, y) => y.f - x.f || x.sym - y.sym);
    let k = 0;
    for (let bits = 1; bits <= maxLen; bits++) {
      for (let c = 0; c < blCount[bits] && k < order.length; c++) order[k++].len = bits;
    }
    while (k < order.length) order[k++].len = maxLen;
  }
  for (const lf of leaves) lengths[lf.sym] = lf.len;
  return lengths;
}

function dCodesFromLengths(lengths) {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Uint32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l > 0) codes[i] = dRevBits(nextCode[l]++, l);
  }
  return codes;
}

function dKraftOk(lengths) {
  let k = 0;
  for (const l of lengths) if (l > 0) k += 2 ** -l;
  return k <= 1.000001;
}

const DHASH_BITS = 15;
const DHASH_SIZE = 1 << DHASH_BITS;
const DHASH_MASK = DHASH_SIZE - 1;

class DMatcher {
  constructor(data, maxChain) {
    this.d = data;
    this.n = data.length;
    this.head = new Int32Array(DHASH_SIZE).fill(-1);
    this.prev = new Int32Array(data.length).fill(-1);
    this.maxChain = maxChain;
    this.ins = 0;
  }
  insertUpTo(to) {
    const d = this.d;
    for (let p = this.ins; p < to; p++) {
      if (p + 2 < this.n) {
        const h = (Math.imul(((d[p] << 10) ^ (d[p + 1] << 5) ^ d[p + 2]), 2654435761) >>> (32 - DHASH_BITS)) & DHASH_MASK;
        this.prev[p] = this.head[h];
        this.head[h] = p;
      }
    }
    if (to > this.ins) this.ins = to;
  }
  longest(p, maxLen) {
    const d = this.d, n = this.n;
    if (p + 2 >= n || maxLen < 3) return [0, 0];
    let cand = this.prev[p];
    let bestLen = 2, bestDist = 0;
    const limit = Math.max(0, p - 32768);
    let chain = this.maxChain;
    const p0 = d[p], p1 = d[p + 1], p2 = d[p + 2];
    const maxL = Math.min(maxLen, n - p);
    while (cand >= limit && chain-- > 0) {
      if (d[cand] === p0 && d[cand + 1] === p1 && d[cand + 2] === p2) {
        let len = 3;
        while (len < maxL && d[cand + len] === d[p + len]) len++;
        if (len > bestLen) {
          bestLen = len; bestDist = p - cand;
          if (len >= maxL) break;
        }
      }
      cand = this.prev[cand];
    }
    return bestLen >= 3 ? [bestLen, bestDist] : [0, 0];
  }
}

const DCL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function dBuildDynamicHeader(litLen, distLen) {
  let lastLit = 256;
  for (let i = 257; i < 288; i++) if (litLen[i] > 0) lastLit = i;
  const hlitVal = lastLit - 256;
  let lastDist = 0;
  for (let i = 1; i < 30; i++) if (distLen[i] > 0) lastDist = i;
  const hdistVal = lastDist;
  const seq = [];
  for (let i = 0; i < 257 + hlitVal; i++) seq.push(litLen[i]);
  for (let i = 0; i < 1 + hdistVal; i++) seq.push(distLen[i]);
  const clFreq = new Uint32Array(19);
  const tokens = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); tokens.push([18, take - 11, 7]); clFreq[18]++; r -= take; }
      if (r >= 3) { tokens.push([17, r - 3, 3]); clFreq[17]++; r = 0; }
      while (r > 0) { tokens.push([0, 0, 0]); clFreq[0]++; r--; }
    } else {
      tokens.push([v, 0, 0]); clFreq[v]++;
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); tokens.push([16, take - 3, 2]); clFreq[16]++; r -= take; }
      while (r > 0) { tokens.push([v, 0, 0]); clFreq[v]++; r--; }
    }
    i += run;
  }
  const clLen = dHuffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[DCL_ORDER[hclen - 1]] === 0) hclen--;
  let headerBits = 5 + 5 + 4 + 3 * hclen;
  for (const [s, , eb] of tokens) headerBits += clLen[s] + eb;
  return { hlitVal, hdistVal, hclen, clLen, tokens, headerBits };
}

function dWriteDynamicHeader(bw, h) {
  bw.writeBits(h.hlitVal, 5);
  bw.writeBits(h.hdistVal, 5);
  bw.writeBits(h.hclen - 4, 4);
  const clCodes = dCodesFromLengths(h.clLen);
  for (let k = 0; k < h.hclen; k++) bw.writeBits(h.clLen[DCL_ORDER[k]], 3);
  for (const [s, extra, eb] of h.tokens) {
    bw.writeBits(clCodes[s], h.clLen[s]);
    if (eb > 0) bw.writeBits(extra, eb);
  }
}

function dWriteSymbols(bw, symIsMatch, symA, symB, nsyms, litCodes, litLen, distCodes, distLen) {
  for (let i = 0; i < nsyms; i++) {
    if (!symIsMatch[i]) {
      bw.writeBits(litCodes[symA[i]], litLen[symA[i]]);
    } else {
      const len = symA[i];
      const ls = dLenSymOf(len);
      bw.writeBits(litCodes[ls], litLen[ls]);
      const e = DLEN_EXTRA[ls - 257];
      if (e > 0) bw.writeBits(len - DLEN_BASE[ls - 257], e);
      const ds = dDistSymOf(symB[i]);
      bw.writeBits(distCodes[ds], distLen[ds]);
      const de = DDIST_EXTRA[ds];
      if (de > 0) bw.writeBits(symB[i] - DDIST_BASE[ds], de);
    }
  }
  bw.writeBits(litCodes[256], litLen[256]);
}

function dParseBlock(data, start, end, m, litCost) {
  const maxSyms = end - start + 1;
  const symIsMatch = new Uint8Array(maxSyms);
  const symA = new Uint32Array(maxSyms);
  const symB = new Uint32Array(maxSyms);
  let nsyms = 0;
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  const costMatch = (len, dist) => {
    const ls = dLenSymOf(len);
    return DFIXED_LITLEN[ls] + DLEN_EXTRA[ls - 257] + 5 + DDIST_EXTRA[dDistSymOf(dist)];
  };
  let p = start;
  while (p < end) {
    m.insertUpTo(p + 1);
    const [len1, dist1] = m.longest(p, Math.min(258, end - p));
    if (len1 >= 3) {
      // A match only pays if it beats emitting its bytes as literals
      // (cheap literals like 0 cost ~1-2 bits in the dynamic table).
      let litSum = 0;
      for (let k = 0; k < len1; k++) litSum += litCost[data[p + k]];
      let take = costMatch(len1, dist1) < litSum;
      if (take && p + 1 < end) {
        m.insertUpTo(p + 2);
        const [len2, dist2] = m.longest(p + 1, Math.min(258, end - p - 1));
        if (len2 >= 3 && litCost[data[p]] + costMatch(len2, dist2) < costMatch(len1, dist1)) take = false;
      }
      if (take) {
        symIsMatch[nsyms] = 1; symA[nsyms] = len1; symB[nsyms] = dist1; nsyms++;
        litFreq[dLenSymOf(len1)]++; distFreq[dDistSymOf(dist1)]++;
        p += len1;
        continue;
      }
    }
    symIsMatch[nsyms] = 0; symA[nsyms] = data[p]; nsyms++;
    litFreq[data[p]]++;
    p++;
  }
  litFreq[256]++;
  return { symIsMatch, symA, symB, nsyms, litFreq, distFreq };
}

function dDeflateBlock(data, start, end, last, bw, m) {
  const total = end - start;
  const byteFreq = new Uint32Array(256);
  for (let i = start; i < end; i++) byteFreq[data[i]]++;
  // Pass 1 literal costs from the block's raw byte frequencies. Huffman
  // codes are at least 1 bit: -log2(p) underestimates a dominant byte,
  // which would wrongly reject matches covering it.
  const litCost1 = new Float64Array(256);
  for (let v = 0; v < 256; v++) litCost1[v] = Math.max(1, -Math.log2((byteFreq[v] + 1) / (total + 256)));
  const pass1 = dParseBlock(data, start, end, m, litCost1);
  // Pass 2 re-parses with the real dynamic literal costs from pass 1.
  let pass = pass1;
  {
    let totalDist = 0;
    for (let i = 0; i < 30; i++) totalDist += pass1.distFreq[i];
    if (totalDist === 0) pass1.distFreq[0] = 1;
    const litLen1 = dHuffmanLengths(pass1.litFreq, 15);
    const litCost2 = new Float64Array(256);
    for (let v = 0; v < 256; v++) litCost2[v] = litLen1[v] > 0 ? litLen1[v] : 15;
    pass = dParseBlock(data, start, end, m, litCost2);
  }
  let td = 0;
  for (let i = 0; i < 30; i++) td += pass.distFreq[i];
  if (td === 0) pass.distFreq[0] = 1;
  const { symIsMatch, symA, symB, nsyms, litFreq, distFreq } = pass;
  const litLen = dHuffmanLengths(litFreq, 15);
  const distLen = dHuffmanLengths(distFreq, 15);
  let dynBits = 0;
  for (let i = 0; i < 288; i++) dynBits += litFreq[i] * litLen[i];
  for (let i = 0; i < 30; i++) dynBits += distFreq[i] * distLen[i];
  let fixBits = 0;
  for (let i = 0; i < 288; i++) fixBits += litFreq[i] * DFIXED_LITLEN[i];
  for (let i = 0; i < 30; i++) fixBits += distFreq[i] * 5;
  const hdr = dBuildDynamicHeader(litLen, distLen);
  const tablesValid = dKraftOk(litLen) && dKraftOk(distLen) && dKraftOk(hdr.clLen);
  const useDyn = tablesValid && dynBits + hdr.headerBits < fixBits;
  bw.writeBits(last ? 1 : 0, 1);
  if (!useDyn) {
    bw.writeBits(1, 2);
    const litCodeFixed = dCodesFromLengths(DFIXED_LITLEN);
    const distCodeFixed = dCodesFromLengths(DFIXED_DISTLEN);
    dWriteSymbols(bw, symIsMatch, symA, symB, nsyms, litCodeFixed, DFIXED_LITLEN, distCodeFixed, DFIXED_DISTLEN);
  } else {
    bw.writeBits(2, 2);
    dWriteDynamicHeader(bw, hdr);
    const litCodes = dCodesFromLengths(litLen);
    const distCodes = dCodesFromLengths(distLen);
    dWriteSymbols(bw, symIsMatch, symA, symB, nsyms, litCodes, litLen, distCodes, distLen);
  }
}

function dAdler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** A full zlib stream of `data` with the custom deflate (chain 1024, 256 KiB blocks, 2 parse passes). */
function deflateOptimal(data) {
  const bw = new DBitWriter(data.length + 1024);
  const m = new DMatcher(data, 1024);
  const blockSize = 262144;
  const nb = Math.max(1, Math.ceil(data.length / blockSize));
  for (let b = 0; b < nb; b++) {
    const start = b * blockSize;
    const end = Math.min(data.length, start + blockSize);
    dDeflateBlock(data, start, end, b === nb - 1, bw, m);
  }
  bw.align();
  const raw = bw.bytes();
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78; out[1] = 0xda;
  out.set(raw, 2);
  const ad = dAdler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

async function squeeze(rgba, width, height) {
  const { form, data } = screen(rgba, width, height);
  const zlibBest = await finalDeflate(data);
  const custom = deflateOptimal(data);
  const idat = custom.length < zlibBest.length ? new Uint8Array(custom) : new Uint8Array(zlibBest);
  return pngOfForm(width, height, form, idat);
}

// ---------------------------------------------------------------- main

for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), await squeeze(rgba, width, height));
}
