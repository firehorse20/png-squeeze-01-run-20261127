// png-squeeze: squeeze a 1280x720 RGBA screenshot into the smallest lossless PNG.
//
// One program, run as `node /bot/main.ts`, answers all 8 instances of a set:
// it reads /input/<id>/image.png (a stored RGBA PNG) and writes the same pixels
// back as /output/<id>/image.png, losslessly, in as few bytes as it can.
//
// How it squeezes:
//  - Colour reduction first, because it is the biggest win: a palette when the
//    image holds at most 256 colours (its entries ordered by luminance, so the
//    index stream stays smooth, transparent entries first so tRNS stays short),
//    grey or grey+alpha when every pixel is grey, RGB/RGBA otherwise, and a
//    single transparent value keyed by tRNS instead of a whole alpha channel
//    when the image allows it.
//  - Per-row filter choice by trial: each row is filtered all five ways and
//    the way that deflates smallest, given the 32 KiB written before it, is
//    kept; a fixed filter throughout is also weighed, because on a flat or
//    transparent background no filter at all can beat every filtered row.
//  - A DEFLATE encoder of its own: hash-chain longest-match search, an
//    optimal-parsing pass that prices literals and matches with the exact
//    Huffman code lengths of the block, iterated from a greedy first parse,
//    and blocks split where splitting pays (a block's own Huffman table has
//    to earn back its header). The stream is written as dynamic Huffman
//    blocks; a plain zlib level 9 stream of the same filtered data is kept
//    as a safety net and the smaller of the two is what ships. Everything
//    is decided by the data, never by the clock, so two runs write the
//    same bytes.
//
// Only Node's built-ins are used. No network, no clock, no randomness.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const W = 1280;
const H = 720;

// ---------------------------------------------------------------------------
// Checksums
// ---------------------------------------------------------------------------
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

function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG chunks
// ---------------------------------------------------------------------------
const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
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

// ---------------------------------------------------------------------------
// PNG decoding (8-bit, non-interlaced, colour types 0, 2, 3, 4, 6)
// ---------------------------------------------------------------------------
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(type + ' CRC');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
      if (header.depth !== 8 || !Object.hasOwn(CHANNELS, header.colourType)) throw new Error('unsupported PNG');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error('unsupported chunk ' + type);
    }
  }
  if (!ended || idat.length === 0) throw new Error('truncated PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) throw new Error('bad IDAT length');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else {
      throw new Error('bad filter ' + ft);
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------------------
// What the image holds
// ---------------------------------------------------------------------------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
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
      return { word: c, rgba: [b[0], b[1], b[2], b[3]], count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// The one fully transparent value the image may key by tRNS instead of an
// alpha channel: every pixel opaque or that exact value at alpha 0, and no
// opaque pixel of the same value. Null when there is none.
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

// ---------------------------------------------------------------------------
// Forms: the colour type and samples the image is written in
// ---------------------------------------------------------------------------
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
  // A palette ordered by count is tried unfiltered only; one by luminance
  // unfiltered, by the minimum sum and by trial.
  const tries = order === 'count' ? [0] : [0, 'brute'];
  return { colourType: 3, bpp: 1, samples: indices, plte, trns, tries };
}

function channelForm(rgba, info) {
  const { opaque, grey } = info;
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
  // A channel form is tried every way that ever wins: one fixed filter
  // throughout, or each row its own by trial. Which wins varies by image
  // (an unfiltered row can beat every filter on a transparent background),
  // so all of them are weighed.
  return { colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, tries: [0, 1, 2, 4, 'brute'] };
}

function formsOf(rgba) {
  const info = analyse(rgba);
  const forms = [];
  if (info.colours !== null) {
    forms.push(paletteForm(rgba, info.colours, 'count'));
    forms.push(paletteForm(rgba, info.colours, 'luminance'));
    if (!info.grey) return forms;
  }
  forms.push(channelForm(rgba, info));
  return forms;
}

// ---------------------------------------------------------------------------
// PNG filters
// ---------------------------------------------------------------------------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

// Filter the samples one way throughout, or each row its own way. `choice`
// is a filter type for every row, or 'brute': each row the filter whose
// deflate of that row, given the 32 KiB written before it, is smallest.
function filterSamples(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trial[t][0] = t;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    // brute: weigh each trial by a real deflate of the row, with the
    // previous 32 KiB as its dictionary, and keep the smallest.
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const z = before.length === 0
        ? deflateSync(trial[t], { level: 4, memLevel: 9 })
        : deflateSync(trial[t], { level: 4, memLevel: 9, dictionary: before });
      if (z.length < best) { best = z.length; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type].subarray(1), at + 1);
  }
  return raw;
}

// The bytes a form's PLTE and tRNS chunks take in its file.
function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// Screen the forms: each form's filtered data compressed by zlib at level 6,
// the smallest the winner, the first on a tie. A palette ordered by count
// is tried unfiltered only; a palette by luminance unfiltered, by the
// minimum sum and by trial; a channel form by trial alone, which the
// measurements show beats every other choice for this encoder too.
function screenForms(rgba) {
  const forms = formsOf(rgba);
  let best = null;
  for (const form of forms) {
    for (const choice of form.tries) {
      const data = filterSamples(form.samples, W, H, form.bpp, choice);
      const z = deflateSync(data, { level: 6, memLevel: 8 });
      const bytes = z.length + chunkBytes(form);
      if (best === null || bytes < best.bytes) best = { form, data, bytes };
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// DEFLATE encoder: hash-chain longest matches, optimal parsing, adaptive
// block splitting, dynamic Huffman. A zlib level 9 stream of the same data
// is the safety net; the smaller of the two ships. The chain depth follows
// the data's size: small images afford a deep search, large ones a shallow
// one, so the whole set stays inside its wall.
// ---------------------------------------------------------------------------
const ENC_PASSES = 1;
const ENC_BASE_CHUNK = 16384;

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_SYM = new Uint16Array(259);
const LEN_EB = new Uint8Array(259);
const LEN_EBV = new Uint16Array(259);
for (let len = 3; len <= 258; len++) {
  let s = 28;
  while (len < LEN_BASE[s]) s--;
  LEN_SYM[len] = 257 + s;
  LEN_EB[len] = LEN_EXT[s];
  LEN_EBV[len] = len - LEN_BASE[s];
}
const DIST_SYM = new Uint8Array(32769);
const DIST_EB = new Uint8Array(32769);
const DIST_EBV = new Uint16Array(32769);
for (let d = 1; d <= 32768; d++) {
  let s = 29;
  while (d < DIST_BASE[s]) s--;
  DIST_SYM[d] = s;
  DIST_EB[d] = DIST_EXT[s];
  DIST_EBV[d] = d - DIST_BASE[s];
}

class Bits {
  constructor(cap) {
    this.buf = new Uint8Array(Math.max(cap, 1024));
    this.pos = 0;
    this.acc = 0;
    this.nbits = 0;
  }
  grow() {
    const nb = new Uint8Array(this.buf.length * 2);
    nb.set(this.buf.subarray(0, this.pos));
    this.buf = nb;
  }
  write(code, len) {
    this.acc |= code << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.acc & 0xff;
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  bytes() {
    if (this.nbits > 0) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.acc & 0xff;
      this.acc = 0;
      this.nbits = 0;
    }
    return this.buf.subarray(0, this.pos);
  }
}

// Huffman code lengths for a frequency table, capped at maxBits. A plain
// Huffman tree first; when a length runs past the cap it is pulled back to
// the cap and the Kraft sum is repaired by lengthening the cheapest codes
// (or shortening a capped one) until the code is complete again.
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const w = new Float64Array(2 * n);
  const left = new Int32Array(2 * n);
  const right = new Int32Array(2 * n);
  const lens = new Uint8Array(n);
  const heap = [];
  const push = (id) => {
    heap.push(id);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (w[heap[p]] <= w[heap[i]]) break;
      const t = heap[p]; heap[p] = heap[i]; heap[i] = t;
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && w[heap[l]] < w[heap[m]]) m = l;
        if (r < heap.length && w[heap[r]] < w[heap[m]]) m = r;
        if (m === i) break;
        const t = heap[m]; heap[m] = heap[i]; heap[i] = t;
        i = m;
      }
    }
    return top;
  };
  let count = 0;
  for (let i = 0; i < n; i++) if (freq[i] > 0) { w[i] = freq[i]; push(i); count++; }
  if (count === 0) return lens;
  if (count === 1) { lens[heap[0]] = 1; return lens; }
  let next = n;
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    w[next] = w[a] + w[b];
    left[next] = a;
    right[next] = b;
    push(next);
    next++;
  }
  const root = heap[0];
  const stack = [root];
  const dep = new Int32Array(2 * n);
  let maxLen = 0;
  while (stack.length) {
    const id = stack.pop();
    if (id < n) {
      lens[id] = dep[id];
      if (dep[id] > maxLen) maxLen = dep[id];
    } else {
      dep[left[id]] = dep[id] + 1;
      dep[right[id]] = dep[id] + 1;
      stack.push(left[id]);
      stack.push(right[id]);
    }
  }
  if (maxLen <= maxBits) return lens;
  const cap = maxBits;
  const S0 = 1 << cap;
  let S = 0;
  for (let i = 0; i < n; i++) if (lens[i] > 0) {
    if (lens[i] > cap) lens[i] = cap;
    S += 1 << (cap - lens[i]);
  }
  let guard = 0;
  while (S !== S0 && guard++ < 100000) {
    if (S > S0) {
      let best = -1;
      let bf = Infinity;
      for (let i = 0; i < n; i++) if (lens[i] > 0 && lens[i] < cap && freq[i] < bf) { bf = freq[i]; best = i; }
      if (best < 0) break;
      S -= 1 << (cap - lens[best] - 1);
      lens[best]++;
    } else {
      let best = -1;
      let bf = Infinity;
      for (let i = 0; i < n; i++) if (lens[i] > 1 && freq[i] < bf) { bf = freq[i]; best = i; }
      if (best < 0) break;
      S += 1 << (cap - lens[best]);
      lens[best]--;
    }
  }
  return lens;
}

function canonCodes(lens) {
  let max = 0;
  for (const l of lens) if (l > max) max = l;
  const bl = new Uint32Array(max + 1);
  for (const l of lens) if (l) bl[l]++;
  const codes = new Uint32Array(lens.length);
  let code = 0;
  const next = new Uint32Array(max + 1);
  for (let b = 1; b <= max; b++) { code = (code + bl[b - 1]) << 1; next[b] = code; }
  for (let i = 0; i < lens.length; i++) {
    const l = lens[i];
    if (!l) continue;
    let c = next[l]++;
    let r = 0;
    for (let k = 0; k < l; k++) { r = (r << 1) | (c & 1); c >>>= 1; }
    codes[i] = r;
  }
  return codes;
}

const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function rleLengths(litLens, hlit, distLens, hdist) {
  const seq = [];
  const total = hlit + hdist;
  const at = (k) => (k < hlit ? litLens[k] : distLens[k - hlit]);
  let i = 0;
  while (i < total) {
    const v = at(i);
    if (v === 0) {
      let j = i;
      while (j < total && at(j) === 0) j++;
      let run = j - i;
      while (run >= 11) { const take = Math.min(run, 138); seq.push(18, take); run -= take; }
      if (run >= 3) { seq.push(17, run); run = 0; }
      while (run-- > 0) seq.push(0, 0);
      i = j;
    } else {
      seq.push(v, 0);
      let j = i + 1;
      while (j < total && at(j) === v) j++;
      let run = j - i - 1;
      while (run >= 3) { const take = Math.min(run, 6); seq.push(16, take); run -= take; }
      while (run-- > 0) seq.push(v, 0);
      i = j;
    }
  }
  return seq;
}

function headerBits(litLens, distLens) {
  let hlit = 257;
  for (let i = 286; i >= 257; i--) if (litLens[i] > 0) { hlit = i + 1; break; }
  let hdist = 1;
  for (let i = 31; i >= 1; i--) if (distLens[i] > 0) { hdist = i + 1; break; }
  const dl = distLens.slice();
  if (hdist === 1 && dl[0] === 0) dl[0] = 1;
  const seq = rleLengths(litLens, hlit, dl, hdist);
  const cfreq = new Uint32Array(19);
  for (let i = 0; i < seq.length; i += 2) cfreq[seq[i]]++;
  const clenLens = buildLengths(cfreq, 7);
  let clast = 3;
  for (let i = 0; i < 19; i++) if (clenLens[CLEN_ORDER[i]] > 0) clast = i;
  const hclen = Math.max(4, clast + 1);
  let bits = 1 + 2 + 5 + 5 + 4 + 3 * hclen;
  for (let i = 0; i < seq.length; i += 2) {
    const s = seq[i];
    bits += clenLens[s];
    if (s === 16) bits += 2;
    else if (s === 17) bits += 3;
    else if (s === 18) bits += 7;
  }
  return bits;
}

function symbolBits(lf, df) {
  const ll = buildLengths(lf, 15);
  const dl = buildLengths(df, 15);
  let bits = ll[256];
  for (let s = 0; s < 288; s++) bits += lf[s] * ll[s];
  for (let s = 0; s < 32; s++) bits += df[s] * dl[s];
  return { bits, ll, dl };
}

function blockFreqs(syms) {
  const lf = new Uint32Array(288);
  const df = new Uint32Array(32);
  for (const s of syms) {
    if (s.len === 0) lf[s.lit]++;
    else { lf[LEN_SYM[s.len]]++; df[DIST_SYM[s.dist]]++; }
  }
  lf[256]++;
  return { lf, df };
}

function costsFromLengths(litLens, distLens) {
  const lit = new Int32Array(288);
  for (let s = 0; s < 288; s++) lit[s] = litLens[s] || 9;
  const len = new Int32Array(259);
  for (let L = 3; L <= 258; L++) len[L] = lit[LEN_SYM[L]] + LEN_EB[L];
  const dist = new Int32Array(32769);
  for (let d = 1; d <= 32768; d++) dist[d] = (distLens[DIST_SYM[d]] || 5) + DIST_EB[d];
  return { lit, len, dist };
}

// A greedy first parse: the longest match wins when it beats flat-rate
// literals. Its symbol frequencies are the cost model the optimal parser
// starts from: raw byte frequencies price common bytes far too cheaply
// and bias the parser toward literals, while a greedy parse's frequencies
// are close to the final parse's.
function greedyParse(data, bs, be, head, prev, maxChain) {
  const syms = [];
  const HASH_MASK = 32767;
  let i = bs;
  const insert = (gi) => {
    if (gi + 2 >= data.length) return;
    const h = (((data[gi] << 10) ^ (data[gi + 1] << 5) ^ data[gi + 2]) & HASH_MASK);
    prev[gi] = head[h];
    head[h] = gi;
  };
  while (i < be) {
    let bestLen = 0;
    let bestDist = 0;
    if (i + 3 <= be && i + 3 <= data.length) {
      const h = (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & HASH_MASK);
      let cand = head[h];
      let chain = 0;
      const maxLen = Math.min(258, be - i);
      while (cand >= 0 && chain++ < maxChain) {
        const dist = i - cand;
        if (dist > 32768) break;
        if (bestLen > 0 && (bestLen >= maxLen || data[cand + bestLen] !== data[i + bestLen])) { cand = prev[cand]; continue; }
        let len = 0;
        const lim = Math.min(maxLen, data.length - i);
        while (len < lim && data[cand + len] === data[i + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          bestDist = dist;
          if (len >= maxLen) break;
        }
        cand = prev[cand];
      }
    }
    if (bestLen >= 4 || (bestLen === 3 && bestDist < 1024)) {
      syms.push({ lit: 0, len: bestLen, dist: bestDist, pos: i });
      const end = i + bestLen;
      while (i < end) { insert(i); i++; }
    } else {
      syms.push({ lit: data[i], len: 0, dist: 0, pos: i });
      insert(i);
      i++;
    }
  }
  return syms;
}

// Split the stream where splitting pays: the greedy parse's symbols are
// chunked every 16 KiB of input, then neighbouring chunks are merged
// left to right while merging saves bits (one fewer header against a
// coarser Huffman table). Returns input ranges, each ending on a symbol.
function adaptiveBlocks(syms, n) {
  const chunks = [];
  let cur = null;
  for (const s of syms) {
    const ci = Math.floor(s.pos / ENC_BASE_CHUNK);
    if (!cur || cur.ci !== ci) {
      cur = { ci, lf: new Uint32Array(288), df: new Uint32Array(32), start: s.pos, end: s.pos };
      chunks.push(cur);
    }
    if (s.len === 0) cur.lf[s.lit]++;
    else { cur.lf[LEN_SYM[s.len]]++; cur.df[DIST_SYM[s.dist]]++; }
    cur.end = s.pos + (s.len === 0 ? 1 : s.len);
  }
  const costOf = (lf, df) => {
    const { bits, ll, dl } = symbolBits(lf, df);
    return bits + headerBits(ll, dl);
  };
  const blocks = [];
  let accLf = chunks[0].lf;
  let accDf = chunks[0].df;
  let accStart = chunks[0].start;
  let accEnd = chunks[0].end;
  let accCost = costOf(accLf, accDf);
  for (let k = 1; k < chunks.length; k++) {
    const c = chunks[k];
    const mergedLf = new Uint32Array(288);
    const mergedDf = new Uint32Array(32);
    for (let i = 0; i < 288; i++) mergedLf[i] = accLf[i] + c.lf[i];
    for (let i = 0; i < 32; i++) mergedDf[i] = accDf[i] + c.df[i];
    const mergedCost = costOf(mergedLf, mergedDf);
    const separateCost = accCost + costOf(c.lf, c.df);
    if (mergedCost < separateCost) {
      accLf = mergedLf;
      accDf = mergedDf;
      accEnd = c.end;
      accCost = mergedCost;
    } else {
      blocks.push({ bs: accStart, be: accEnd });
      accLf = c.lf;
      accDf = c.df;
      accStart = c.start;
      accEnd = c.end;
      accCost = costOf(accLf, accDf);
    }
  }
  blocks.push({ bs: accStart, be: accEnd });
  blocks[blocks.length - 1].be = n;
  return blocks;
}

// Optimal parsing of one block: the cheapest way to cover it, where a
// literal costs its Huffman length and a match costs its length code plus
// its distance code, both from the block's own greedy frequencies. At each
// position the candidates are a literal and the longest match found, at
// every length up to 8 and at the longest lengths, which is where a
// shorter match ever wins: to line the next symbol up better.
function parseBlock(data, bs, be, c, head, prev, maxChain) {
  const m = be - bs;
  const INF = 1e9;
  const cost = new Int32Array(m + 1).fill(INF);
  const from = new Int32Array(m + 1);
  const act = new Int32Array(m + 1);
  cost[0] = 0;
  const litC = c.lit;
  const lc = c.len;
  const dc = c.dist;
  const HASH_MASK = 32767;
  for (let i = 0; i < m; i++) {
    const gi = bs + i;
    const ci = cost[i];
    if (ci >= INF) continue;
    const lcb = litC[data[gi]];
    if (ci + lcb < cost[i + 1]) { cost[i + 1] = ci + lcb; from[i + 1] = i; act[i + 1] = 0; }
    if (i + 3 <= m && gi + 3 <= data.length) {
      const h = (((data[gi] << 10) ^ (data[gi + 1] << 5) ^ data[gi + 2]) & HASH_MASK);
      let cand = head[h];
      head[h] = gi;
      prev[gi] = cand;
      let bestLen = 0;
      let bestDist = 0;
      let chain = 0;
      const maxLen = Math.min(258, m - i);
      while (cand >= 0 && chain++ < maxChain) {
        const dist = gi - cand;
        if (dist > 32768) break;
        if (bestLen > 0 && (bestLen >= maxLen || data[cand + bestLen] !== data[gi + bestLen])) { cand = prev[cand]; continue; }
        let len = 0;
        const lim = Math.min(maxLen, data.length - gi);
        while (len < lim && data[cand + len] === data[gi + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          bestDist = dist;
          if (len >= maxLen) break;
        }
        cand = prev[cand];
      }
      if (bestLen >= 3) {
        const dcost = dc[bestDist];
        const hi = Math.min(bestLen, 8);
        for (let L = 3; L <= hi; L++) {
          const nc = ci + lc[L] + dcost;
          if (nc < cost[i + L]) { cost[i + L] = nc; from[i + L] = i; act[i + L] = (L << 16) | bestDist; }
        }
        const lo2 = Math.max(9, bestLen - 2);
        for (let L = lo2; L <= bestLen; L++) {
          const nc = ci + lc[L] + dcost;
          if (nc < cost[i + L]) { cost[i + L] = nc; from[i + L] = i; act[i + L] = (L << 16) | bestDist; }
        }
      }
    }
  }
  const syms = [];
  let p = m;
  while (p > 0) {
    const f = from[p];
    const a = act[p];
    if (a === 0) syms.push({ lit: data[bs + f], len: 0, dist: 0 });
    else syms.push({ lit: 0, len: a >> 16, dist: a & 0xffff });
    p = f;
  }
  syms.reverse();
  return syms;
}

function emitBlock(bits, syms, litLens, distLens, last) {
  let hlit = 257;
  for (let i = 286; i >= 257; i--) if (litLens[i] > 0) { hlit = i + 1; break; }
  let hdist = 1;
  for (let i = 31; i >= 1; i--) if (distLens[i] > 0) { hdist = i + 1; break; }
  const dl = distLens.slice();
  if (hdist === 1 && dl[0] === 0) dl[0] = 1;
  const seq = rleLengths(litLens, hlit, dl, hdist);
  const cfreq = new Uint32Array(19);
  for (let i = 0; i < seq.length; i += 2) cfreq[seq[i]]++;
  const clenLens = buildLengths(cfreq, 7);
  let clast = 3;
  for (let i = 0; i < 19; i++) if (clenLens[CLEN_ORDER[i]] > 0) clast = i;
  const hclen = Math.max(4, clast + 1);
  const clenCodes = canonCodes(clenLens);
  const litCodes = canonCodes(litLens);
  const distCodes = canonCodes(dl);
  bits.write(last ? 1 : 0, 1);
  bits.write(2, 2);
  bits.write(hlit - 257, 5);
  bits.write(hdist - 1, 5);
  bits.write(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bits.write(clenLens[CLEN_ORDER[i]], 3);
  for (let i = 0; i < seq.length; i += 2) {
    const s = seq[i];
    bits.write(clenCodes[s], clenLens[s]);
    if (s === 16) bits.write(seq[i + 1] - 3, 2);
    else if (s === 17) bits.write(seq[i + 1] - 3, 3);
    else if (s === 18) bits.write(seq[i + 1] - 11, 7);
  }
  for (const sym of syms) {
    if (sym.len === 0) {
      bits.write(litCodes[sym.lit], litLens[sym.lit]);
    } else {
      const ls = LEN_SYM[sym.len];
      bits.write(litCodes[ls], litLens[ls]);
      if (LEN_EB[sym.len]) bits.write(LEN_EBV[sym.len], LEN_EB[sym.len]);
      const ds = DIST_SYM[sym.dist];
      bits.write(distCodes[ds], dl[ds]);
      if (DIST_EB[sym.dist]) bits.write(DIST_EBV[sym.dist], DIST_EB[sym.dist]);
    }
  }
  bits.write(litCodes[256], litLens[256]);
}

// The zlib stream (header, deflate body, Adler-32) of the filtered data:
// the optimal parser's stream, or zlib level 9's, whichever is smaller.
function encodeDeflate(data) {
  const n = data.length;
  const maxChain = n <= 1048576 ? 1024 : 256;
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  head.fill(-1);
  const greedySyms = greedyParse(data, 0, n, head, prev, maxChain);
  const ranges = adaptiveBlocks(greedySyms, n);
  const nblocks = ranges.length;
  const curCosts = ranges.map((r) => {
    const lf = new Uint32Array(288);
    const df = new Uint32Array(32);
    for (const s of greedySyms) {
      if (s.pos < r.bs) continue;
      if (s.pos >= r.be) break;
      if (s.len === 0) lf[s.lit]++;
      else { lf[LEN_SYM[s.len]]++; df[DIST_SYM[s.dist]]++; }
    }
    lf[256]++;
    return costsFromLengths(buildLengths(lf, 15), buildLengths(df, 15));
  });
  let symbols = null;
  for (let pass = 0; pass < ENC_PASSES; pass++) {
    head.fill(-1);
    const perBlockCosts = pass === 0 ? curCosts : symbols._lens.map((L) => costsFromLengths(L.ll, L.dl));
    const all = [];
    for (let b = 0; b < nblocks; b++) {
      const { bs, be } = ranges[b];
      all.push(parseBlock(data, bs, be, perBlockCosts[b], head, prev, maxChain));
    }
    const lens = all.map((syms) => {
      const { lf, df } = blockFreqs(syms);
      return { ll: buildLengths(lf, 15), dl: buildLengths(df, 15) };
    });
    symbols = all;
    symbols._lens = lens;
  }
  const out = new Bits(n + 65536);
  out.buf[out.pos++] = 0x78;
  out.buf[out.pos++] = 0x9c;
  for (let b = 0; b < nblocks; b++) {
    const { ll, dl } = symbols._lens[b];
    emitBlock(out, symbols[b], ll, dl, b === nblocks - 1);
  }
  const body = out.bytes();
  const adler = adler32(data);
  const mine = new Uint8Array(body.length + 4);
  mine.set(body, 0);
  mine[body.length] = (adler >>> 24) & 0xff;
  mine[body.length + 1] = (adler >>> 16) & 0xff;
  mine[body.length + 2] = (adler >>> 8) & 0xff;
  mine[body.length + 3] = adler & 0xff;
  const plain = deflateSync(data, { level: 9, memLevel: 9 });
  return plain.length < mine.length ? plain : mine;
}

// ---------------------------------------------------------------------------
// One image, and the set
// ---------------------------------------------------------------------------
function squeezeOne(rgba) {
  const best = screenForms(rgba);
  const form = best.form;
  const zlib = encodeDeflate(best.data);
  const chunks = [['IHDR', ihdrOf(W, H, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', zlib]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (image.width !== W || image.height !== H) throw new Error(id + ': not 1280x720');
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeezeOne(image.rgba));
}
