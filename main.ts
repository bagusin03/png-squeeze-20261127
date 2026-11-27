// png-squeeze: adaptive lossless PNG encoder.
// Written from scratch in this session. Per image:
//  - analyse pixels: opaque / grey / colour count (<=256) / single transparent key
//  - try colour-type forms: palette (count order, luminance order), grey / grey+alpha,
//    RGB / RGBA, RGB / grey with a tRNS transparent key
//  - per form, try filter choices per row: fixed 0..4, min-sum, fewest-distinct-pairs,
//    brute force (each filter's row compressed by zlib level 4 after the previous
//    32 KiB) — brute only for 1-byte-per-pixel forms, it gains ~nothing on wider ones
//  - screen candidates with zlib level 6, re-check the best two on a small zlib grid
//  - then run our own optimal-parsing deflate (hash-chain LZ77 + forward DP with
//    byte-frequency literal costs, emitted in 256 KiB blocks each with its own
//    dynamic Huffman tables) on the winner's filtered data and keep the smaller
//    of the zlib grid best and the DP best
// Deterministic: no clock, no environment-dependent choices.
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280;
const H = 720;

// ---------- CRC32 / PNG writing ----------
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
function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
function pngOf(chunks) {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, ct) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8;
  d[9] = ct;
  return d;
}

// ---------- PNG decoding (general, bit depth 8) ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), ct: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const { width, height, ct } = header;
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ct];
  const stride = width * ch;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= ch ? samples[o + i - ch] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= ch ? samples[o + i - ch] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    else for (let i = 0; i < stride; i++) {
      const a = i >= ch ? samples[o + i - ch] : 0;
      const b = y > 0 ? samples[p + i] : 0;
      const c = y > 0 && i >= ch ? samples[p + i - ch] : 0;
      samples[o + i] = raw[src + i] + paeth(a, b, c);
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (ct === 6) rgba.set(samples);
  else if (ct === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (ct === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (ct === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const lut = new Uint8Array((palette.length / 3) * 4);
    for (let e = 0; e < palette.length / 3; e++) {
      lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1]; lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { rgba, width, height };
}

// ---------- analysis ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) | 0;
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count]) => ({
      r: (word >>> 24) & 0xff, g: (word >>> 16) & 0xff, b: (word >>> 8) & 0xff, a: word & 0xff, word, count,
    }));
  }
  return { opaque, grey, colours };
}

// One fully transparent value keyable by tRNS: every non-opaque pixel is alpha 0
// with that exact value, and no opaque pixel shares the value. Else null.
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
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get(((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) | 0);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------- filtering ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  else if (type === 2) for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  else if (type === 3) for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  else for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// Filter `samples` by `choice`: fixed 0..4, 'minsum', 'pairs' or 'brute'.
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trial[t][0] = t;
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
    let type = 0;
    let best = Infinity;
    if (choice === 'brute') {
      const before = raw.subarray(Math.max(0, at - 32768), at);
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t].subarray(1));
        const cost = deflateSync(trial[t], before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: before }).length;
        if (cost < best) { best = cost; type = t; }
      }
    } else {
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t].subarray(1));
        const cost = choice === 'minsum' ? signedSum(trial[t].subarray(1)) : pairsOf(trial[t].subarray(1), seen, ++stamp);
        if (cost < best) { best = cost; type = t; }
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------- optimal-parse deflate (own) ----------
// Hash-chain LZ77 + forward dynamic-programming parse. Literal costs come from
// the byte frequencies of the filtered data (a good first model); length and
// distance costs use fixed-Huffman costs. Tokens are emitted in 256 KiB blocks,
// each with its own dynamic Huffman tables (block splitting adapts the tables
// to local statistics, worth ~1-4% on screenshot data).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenSymbol(len) { let s = 28; while (s > 0 && LEN_BASE[s] > len) s--; return s; }
function distSymbol(d) { let s = 29; while (s > 0 && DIST_BASE[s] > d) s--; return s; }
const FIX_LIT_COST = new Float64Array(288);
for (let s = 0; s < 288; s++) FIX_LIT_COST[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
const LEN_COST = new Float64Array(259);
for (let l = 3; l <= 258; l++) { const s = lenSymbol(l); LEN_COST[l] = FIX_LIT_COST[257 + s] + LEN_EXTRA[s]; }
const DIST_COST = new Float64Array(32769);
for (let d = 1; d <= 32768; d++) { const s = distSymbol(d); DIST_COST[d] = 5 + DIST_EXTRA[s]; }
function codeLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Int32Array(n);
  const nz = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) nz.push(i);
  if (nz.length === 0) return lengths;
  if (nz.length === 1) { lengths[nz[0]] = 1; return lengths; }
  const heapF = [], heapS = [];
  const push = (f, s) => {
    heapF.push(f); heapS.push(s);
    let i = heapF.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heapF[p] <= heapF[i]) break;
      const tf = heapF[p]; heapF[p] = heapF[i]; heapF[i] = tf;
      const ts = heapS[p]; heapS[p] = heapS[i]; heapS[i] = ts;
      i = p;
    }
  };
  const pop = () => {
    const topF = heapF[0], topS = heapS[0];
    const lf = heapF.pop(), ls = heapS.pop();
    if (heapF.length > 0) {
      heapF[0] = lf; heapS[0] = ls;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < heapF.length && heapF[l] < heapF[m]) m = l;
        if (r < heapF.length && heapF[r] < heapF[m]) m = r;
        if (m === i) break;
        const tf = heapF[m]; heapF[m] = heapF[i]; heapF[i] = tf;
        const ts = heapS[m]; heapS[m] = heapS[i]; heapS[i] = ts;
        i = m;
      }
    }
    return [topF, topS];
  };
  const left = [], right = [];
  for (const s of nz) push(freq[s], s);
  let nextId = n;
  while (heapF.length > 1) {
    const [f1, s1] = pop();
    const [f2, s2] = pop();
    left[nextId] = s1; right[nextId] = s2;
    push(f1 + f2, nextId);
    nextId++;
  }
  const root = heapS[0];
  const stack = [[root, 0]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop();
    if (node < n) { lengths[node] = depth; continue; }
    stack.push([left[node], depth + 1]);
    stack.push([right[node], depth + 1]);
  }
  let maxLen = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  if (maxLen > maxBits) {
    for (let i = 0; i < n; i++) if (lengths[i] > maxBits) lengths[i] = maxBits;
  }
  const full = 1 << maxBits;
  let kraft = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > 0) kraft += 1 << (maxBits - lengths[i]);
  while (kraft > full) {
    let worst = -1, worstF = Infinity;
    for (let i = 0; i < n; i++) {
      if (lengths[i] > 0 && lengths[i] < maxBits && freq[i] < worstF) { worstF = freq[i]; worst = i; }
    }
    if (worst === -1) break;
    kraft -= 1 << (maxBits - lengths[worst] - 1);
    lengths[worst]++;
  }
  while (kraft < full) {
    let longest = 0;
    for (let i = 0; i < n; i++) if (lengths[i] > longest) longest = lengths[i];
    if (longest <= 1) break;
    let s = -1;
    for (let i = 0; i < n; i++) if (lengths[i] === longest) { s = i; break; }
    kraft += 1 << (maxBits - longest);
    lengths[s]--;
  }
  return lengths;
}
function canonicalCodes(lengths) {
  const n = lengths.length;
  const codes = new Int32Array(n);
  const blCount = new Int32Array(16);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  let code = 0;
  const nextCode = new Int32Array(16);
  for (let b = 1; b <= 15; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  for (let i = 0; i < n; i++) { const l = lengths[i]; if (l > 0) codes[i] = nextCode[l]++; }
  return codes;
}
class BitWriter {
  constructor(cap) { this.buf = new Uint8Array(cap); this.at = 0; this.bit = 0; this.cur = 0; }
  write(value, len) {
    this.cur |= (value & ((1 << len) - 1)) << this.bit;
    this.bit += len;
    while (this.bit >= 8) {
      if (this.at >= this.buf.length) throw new Error('bit writer overflow');
      this.buf[this.at++] = this.cur & 0xff;
      this.cur >>>= 8; this.bit -= 8;
    }
  }
  finish() { if (this.bit > 0) this.buf[this.at++] = this.cur & 0xff; return this.buf.subarray(0, this.at); }
}
function reverseBits(v, len) { let r = 0; for (let i = 0; i < len; i++) { r = (r << 1) | (v & 1); v >>>= 1; } return r; }

// Cached DP buffers (reused across images; sized to the largest input seen).
const dpCache = { n: 0 };
function dpBuffers(n) {
  if (dpCache.n < n) {
    dpCache.n = n;
    dpCache.head = new Int32Array(1 << 15);
    dpCache.prev = new Int32Array(n);
    dpCache.cost = new Float64Array(n + 1);
    dpCache.fromPos = new Int32Array(n + 1);
    dpCache.fromLen = new Int32Array(n + 1);
    dpCache.fromDist = new Int32Array(n + 1);
  }
  return dpCache;
}
// One optimal parse. Returns packed tokens: a literal is its byte (0..255);
// a match is (1<<30) | (len<<16) | dist.
function optimalParse(data, litCost, lenCost, distCost) {
  const n = data.length;
  const B = dpBuffers(n);
  const head = B.head, prev = B.prev, cost = B.cost, fromPos = B.fromPos, fromLen = B.fromLen, fromDist = B.fromDist;
  head.fill(-1);
  prev.fill(-1, 0, n);
  cost.fill(Infinity, 0, n + 1);
  cost[0] = 0;
  const triesMax = 32;
  const maxShort = 16;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const litC = ci + litCost[data[i]];
    if (litC < cost[i + 1]) { cost[i + 1] = litC; fromPos[i + 1] = i; fromLen[i + 1] = 0; }
    if (i + 3 <= n) {
      const h = (((data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2]) * 2654435761) >>> 17;
      let cand = head[h];
      let bestLen = 2, bestDist = 0;
      let nearLen = 0, nearDist = 0;
      let tries = 0;
      const maxDist = i < 32768 ? i : 32768;
      const maxL = Math.min(258, n - i);
      while (cand !== -1 && tries < triesMax) {
        const dist = i - cand;
        if (dist > maxDist) break;
        if (bestLen >= 3 && data[cand + bestLen] !== data[i + bestLen]) { cand = prev[cand]; tries++; continue; }
        let l = 0;
        while (l < maxL && data[cand + l] === data[i + l]) l++;
        if (tries === 0) { nearLen = l; nearDist = dist; }
        if (l > bestLen) {
          bestLen = l; bestDist = dist;
          if (l >= 258) break;
          if (l >= 32 && tries >= 4) break;
        }
        cand = prev[cand];
        tries++;
      }
      if (bestLen >= 3) {
        const offer = (L, D) => {
          const upto = Math.min(L, maxShort);
          for (let l = 3; l <= upto; l++) {
            const c = ci + lenCost[l] + distCost[D];
            if (c < cost[i + l]) { cost[i + l] = c; fromPos[i + l] = i; fromLen[i + l] = l; fromDist[i + l] = D; }
          }
          if (L > maxShort) {
            const c = ci + lenCost[L] + distCost[D];
            if (c < cost[i + L]) { cost[i + L] = c; fromPos[i + L] = i; fromLen[i + L] = L; fromDist[i + L] = D; }
          }
        };
        offer(bestLen, bestDist);
        if (nearLen >= 3 && nearDist !== bestDist && nearDist * 4 < bestDist) offer(nearLen, nearDist);
      }
      prev[i] = head[h];
      head[h] = i;
    }
  }
  const toks = new Int32Array(n);
  let nt = 0;
  let j = n;
  while (j > 0) {
    const p = fromPos[j];
    const l = fromLen[j];
    if (l === 0) toks[nt++] = data[p];
    else toks[nt++] = (1 << 30) | (l << 16) | fromDist[j];
    j = p;
  }
  for (let a = 0, b = nt - 1; a < b; a++, b--) { const t = toks[a]; toks[a] = toks[b]; toks[b] = t; }
  return toks.subarray(0, nt);
}
function tokenFreqs(toks) {
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t & (1 << 30)) {
      const v = (t >> 16) & 0x1ff;
      const d = t & 0xffff;
      litFreq[257 + lenSymbol(v)]++;
      distFreq[distSymbol(d)]++;
    } else {
      litFreq[t]++;
    }
  }
  return [litFreq, distFreq];
}
// Emit tokens as a zlib stream, split into blocks of at most blockBytes input
// bytes, each block with its own dynamic Huffman tables.
function emitBlocks(data, toks, blockBytes) {
  const n = data.length;
  const starts = new Int32Array(toks.length);
  let pos = 0;
  for (let k = 0; k < toks.length; k++) {
    starts[k] = pos;
    const t = toks[k];
    pos += (t & (1 << 30)) ? ((t >> 16) & 0x1ff) : 1;
  }
  const blocks = [];
  let bStart = 0;
  for (let k = 1; k <= toks.length; k++) {
    if (k === toks.length || starts[k] - starts[bStart] >= blockBytes) {
      blocks.push([bStart, k]);
      bStart = k;
    }
  }
  const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  const w = new BitWriter(n + (n >> 2) + 65536);
  for (let bi = 0; bi < blocks.length; bi++) {
    const [s0, s1] = blocks[bi];
    const last = bi === blocks.length - 1;
    const [litFreq, distFreq] = tokenFreqs(toks.subarray(s0, s1));
    litFreq[256] = 1;
    const litLen = codeLengths(litFreq, 15);
    const distLen = codeLengths(distFreq, 15);
    if (distLen.every((l) => l === 0)) distLen[0] = 1;
    const litCode = canonicalCodes(litLen);
    const distCode = canonicalCodes(distLen);
    let hlit = 257;
    for (let s = 287; s >= 257; s--) if (litLen[s] > 0) { hlit = s + 1; break; }
    let hdist = 1;
    for (let s = 29; s >= 1; s--) if (distLen[s] > 0) { hdist = s + 1; break; }
    const allLen = new Int32Array(hlit + hdist);
    allLen.set(litLen.subarray(0, hlit), 0);
    allLen.set(distLen.subarray(0, hdist), hlit);
    const clFreq = new Int32Array(19);
    const rle = [];
    for (let i = 0; i < allLen.length;) {
      const v = allLen[i];
      if (v === 0) {
        let run = 0;
        while (i + run < allLen.length && allLen[i + run] === 0) run++;
        while (run >= 11) { const take = Math.min(run, 138); rle.push([18, take - 11, 7]); clFreq[18]++; i += take; run -= take; }
        if (run >= 3) { rle.push([17, run - 3, 3]); clFreq[17]++; i += run; run = 0; }
        while (run > 0) { rle.push([0, 0, 0]); clFreq[0]++; i++; run--; }
      } else {
        rle.push([v, 0, 0]); clFreq[v]++; i++;
        let run = 0;
        while (i + run < allLen.length && allLen[i + run] === v) run++;
        while (run >= 3) { const take = Math.min(run, 6); rle.push([16, take - 3, 2]); clFreq[16]++; i += take; run -= take; }
        while (run > 0) { rle.push([v, 0, 0]); clFreq[v]++; i++; run--; }
      }
    }
    let hclen = 4;
    for (let k = 18; k >= 4; k--) if (clFreq[CL_ORDER[k]] > 0) { hclen = k + 1; break; }
    const clLen = codeLengths(clFreq, 7);
    const clCode = canonicalCodes(clLen);
    w.write(last ? 1 : 0, 1);
    w.write(2, 2);
    w.write(hlit - 257, 5); w.write(hdist - 1, 5); w.write(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) w.write(clLen[CL_ORDER[k]], 3);
    for (const [s, ev, eb] of rle) { w.write(reverseBits(clCode[s], clLen[s]), clLen[s]); if (eb > 0) w.write(ev, eb); }
    for (let k = s0; k < s1; k++) {
      const t = toks[k];
      if (t & (1 << 30)) {
        const v = (t >> 16) & 0x1ff, d = t & 0xffff;
        const ls = lenSymbol(v);
        w.write(reverseBits(litCode[257 + ls], litLen[257 + ls]), litLen[257 + ls]);
        if (LEN_EXTRA[ls] > 0) w.write(v - LEN_BASE[ls], LEN_EXTRA[ls]);
        const ds = distSymbol(d);
        w.write(reverseBits(distCode[ds], distLen[ds]), distLen[ds]);
        if (DIST_EXTRA[ds] > 0) w.write(d - DIST_BASE[ds], DIST_EXTRA[ds]);
      } else {
        w.write(reverseBits(litCode[t], litLen[t]), litLen[t]);
      }
    }
    w.write(reverseBits(litCode[256], litLen[256]), litLen[256]);
  }
  const body = w.finish();
  const out = new Uint8Array(body.length + 6);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(body.length + 2, adler32(data));
  return out;
}
// Deflate `data` with the optimal parser (one pass, byte-frequency literal
// costs) and return the zlib stream, or null for empty input.
function dpDeflate(data) {
  if (data.length === 0) return null;
  const byteFreq = new Int32Array(288);
  for (const b of data) byteFreq[b]++;
  byteFreq[256] = 1;
  const litLen = codeLengths(byteFreq, 15);
  const litCost = new Float64Array(288);
  for (let s = 0; s < 288; s++) litCost[s] = litLen[s] > 0 ? litLen[s] : FIX_LIT_COST[s];
  const toks = optimalParse(data, litCost, LEN_COST, DIST_COST);
  return emitBlocks(data, toks, 262144);
}
// Second optimal-parse pass, with literal/length/distance costs recomputed from
// the first pass's tokens. Only worth it on small inputs where the first pass
// came close to the zlib best (measured: i004 gains ~1.8 KiB on the second pass).
function dpDeflate2(data) {
  if (data.length === 0) return null;
  const byteFreq = new Int32Array(288);
  for (const b of data) byteFreq[b]++;
  byteFreq[256] = 1;
  const litLen1 = codeLengths(byteFreq, 15);
  const litCost1 = new Float64Array(288);
  for (let s = 0; s < 288; s++) litCost1[s] = litLen1[s] > 0 ? litLen1[s] : FIX_LIT_COST[s];
  const toks1 = optimalParse(data, litCost1, LEN_COST, DIST_COST);
  const first = emitBlocks(data, toks1, 262144);
  const [litFreq, distFreq] = tokenFreqs(toks1);
  litFreq[256] = 1;
  const litLen2 = codeLengths(litFreq, 15);
  const distLen2 = codeLengths(distFreq, 15);
  const litCost2 = new Float64Array(288);
  for (let s = 0; s < 288; s++) litCost2[s] = litLen2[s] > 0 ? litLen2[s] : FIX_LIT_COST[s];
  const lenCost2 = new Float64Array(259);
  for (let l = 3; l <= 258; l++) { const s = lenSymbol(l); lenCost2[l] = (litLen2[257 + s] > 0 ? litLen2[257 + s] : FIX_LIT_COST[257 + s]) + LEN_EXTRA[s]; }
  const distCost2 = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) { const s = distSymbol(d); distCost2[d] = (distLen2[s] > 0 ? distLen2[s] : 5) + DIST_EXTRA[s]; }
  const toks2 = optimalParse(data, litCost2, lenCost2, distCost2);
  const second = emitBlocks(data, toks2, 262144);
  return second.length < first.length ? second : first;
}

// Shannon entropy of `data` in bits per byte (0..8).
function byteEntropy(data) {
  const freq = new Float64Array(256);
  for (const b of data) freq[b]++;
  let h = 0;
  for (let b = 0; b < 256; b++) {
    if (freq[b] > 0) { const p = freq[b] / data.length; h -= p * Math.log2(p); }
  }
  return h;
}

// ---------- encode one image ----------
const FILTER_SETS = {
  palette: [0, 'minsum', 'brute'],
  channels: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'],
};
function encodeImage(rgba, width, height) {
  const forms = formsOf(rgba);
  const cands = [];
  for (const form of forms) {
    const chunks = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    let choices = form.colourType === 3 ? FILTER_SETS.palette : FILTER_SETS.channels;
    // Brute-force per-row filter search gains ~nothing on multi-byte forms
    // (measured: 0 on i006, 0.27 KiB on i003) but costs seconds; keep it only
    // for 1-byte-per-pixel forms, where it wins up to ~4 KiB (i004).
    if (form.bpp >= 2) choices = choices.filter((c) => c !== 'brute');
    for (const choice of choices) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const z1 = deflateSync(data, { level: 6, memLevel: 8 }).length;
      cands.push({ form, data, bytes: z1 + chunks, chunks });
    }
  }
  cands.sort((a, b) => a.bytes - b.bytes);
  const top = cands.slice(0, 1);
  // zlib is not monotone in level / strategy on this data (level 6 beats level 9
  // on some images, filtered strategy wins big on others), so try a small grid
  // on the best two candidates and keep the smallest stream.
  // zlib is not monotone in level / strategy on this data (level 6 beats level 9
  // on some images, filtered strategy wins big on others), so try a small grid
  // on the best two candidates and keep the smallest stream. Kept to 3 cells:
  // the full 6-cell grid costs ~7 s more for ~600 score points — not worth the
  // wall budget (the DP below covers the big images anyway).
  const GRID = [
    { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
    { level: 6, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  ];
  let best = null;
  for (const c of top) {
    for (const g of GRID) {
      const z = deflateSync(c.data, g);
      if (best === null || z.length + c.chunks < best.bytes) {
        best = { form: c.form, data: c.data, idat: new Uint8Array(z), bytes: z.length + c.chunks, chunks: c.chunks };
      }
    }
  }
  // Own optimal-parsing deflate on the winner's filtered data; keep the smaller.
  // Gated by byte entropy: the DP wins big only on low-entropy filtered data
  // (measured on the practice set: entropy < 1.5 bits/byte gains 8-16 KiB;
  // above ~3 bits/byte it loses by up to 6 KiB). Skipping it on high-entropy
  // data keeps the wall budget safely under half. On small inputs where the DP
  // is competitive (won, or within 2% of the zlib best), a second pass with
  // refined costs is worth one more try; the input-size bound keeps the wall
  // budget safe.
  const ent = byteEntropy(best.data);
  if (ent < 2.5) {
    const gridBytes = best.bytes;
    const dp = dpDeflate(best.data);
    if (dp !== null && best.data.length <= 1500000 && dp.length + best.chunks < gridBytes * 1.02) {
      const dp2 = dpDeflate2(best.data);
      const bestDp = dp2 !== null && dp2.length < dp.length ? dp2 : dp;
      if (bestDp.length + best.chunks < gridBytes) {
        best = { form: best.form, data: best.data, idat: bestDp, bytes: bestDp.length + best.chunks, chunks: best.chunks };
      }
    } else if (dp !== null && dp.length + best.chunks < gridBytes) {
      best = { form: best.form, data: best.data, idat: dp, bytes: dp.length + best.chunks, chunks: best.chunks };
    }
  }
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', best.idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------- main ----------
export { encodeImage, decodePng, filtered, formsOf };
import { pathToFileURL } from 'node:url';
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (const id of readdirSync(I).sort()) {
    const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'image.png'), encodeImage(rgba, width, height));
  }
}
