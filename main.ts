// SqueezeLens — smallest-lossless-PNG writer for make.fun png-squeeze-01.
// Original work, written in this session. Node 22 stdlib only (node:fs, node:path, node:zlib).
// Method: decode the stored RGBA screenshot, pick the smallest exact colour form
// (palette / grey / grey+alpha / RGB / RGBA / single-transparent-key + tRNS), choose each
// row's filter by minimum-sum and by brute force (each filter weighed by zlib after the
// 32 KiB written before it), and write the winner with zlib level 9. Deterministic:
// fixed strategy sets, no clock, no randomness, no network.
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync, constants } from 'node:zlib';

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC32 ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------- PNG decode (bit depth 8, non-interlaced, colour types 0/2/3/4/6) ----------
function decodePng(input) {
  const bytes = Buffer.from(input);
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50) throw new Error('not a PNG');
  let off = 8, w = 0, h = 0, bitDepth = 0, colorType = 0;
  const idat = [], plte = [];
  let trns = null;
  while (off < bytes.length) {
    const len = bytes.readUInt32BE(off);
    const type = bytes.toString('ascii', off + 4, off + 8);
    const data = bytes.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
      if (bitDepth !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'PLTE') { for (let i = 0; i < len; i += 3) plte.push([data[i], data[i + 1], data[i + 2]]); }
    else if (type === 'tRNS') trns = data;
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const ch = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
  const stride = w * ch;
  const rgba = new Uint8Array(w * h * 4);
  let p = 0;
  for (let y = 0; y < h; y++) {
    const f = raw[p++];
    const row = raw.subarray(p, p + stride); p += stride;
    const prev = y === 0 ? null : rgba.subarray((y - 1) * w * 4, y * w * 4);
    const out = rgba.subarray(y * w * 4, (y + 1) * w * 4);
    for (let x = 0; x < w; x++) {
      for (let c = 0; c < ch; c++) {
        const i = x * ch + c;
        let v = row[i];
        const a = i >= ch ? row[i - ch] : 0;
        const b = prev ? prev[i] : 0;
        const cc = i >= ch && prev ? prev[i - ch] : 0;
        if (f === 1) v = (v + a) & 255;
        else if (f === 2) v = (v + b) & 255;
        else if (f === 3) v = (v + ((a + b) >> 1)) & 255;
        else if (f === 4) {
          const pp = a + b - cc, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - cc);
          v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : cc)) & 255;
        }
        if (colorType === 0) { out[x * 4] = v; out[x * 4 + 1] = v; out[x * 4 + 2] = v; out[x * 4 + 3] = 255; }
        else if (colorType === 2) { out[x * 4 + c] = v; if (c === 2) out[x * 4 + 3] = 255; }
        else if (colorType === 3) {
          const pal = plte[v] || [0, 0, 0];
          out[x * 4] = pal[0]; out[x * 4 + 1] = pal[1]; out[x * 4 + 2] = pal[2];
          out[x * 4 + 3] = trns && v < trns.length ? trns[v] : 255;
        } else if (colorType === 4) {
          if (c === 0) { out[x * 4] = v; out[x * 4 + 1] = v; out[x * 4 + 2] = v; }
          else out[x * 4 + 3] = v;
        } else { out[x * 4 + c] = v; }
      }
    }
  }
  return { rgba, width: w, height: h };
}

// ---------- analysis ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const key = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
      const k = counts.get(key);
      if (k === undefined) { if (counts.size === 256) many = true; else counts.set(key, 1); }
      else counts.set(key, k + 1);
    }
  }
  const colours = many ? null : [...counts.entries()].map(([key, count]) => ({
    r: (key >>> 24) & 255, g: (key >>> 16) & 255, b: (key >>> 8) & 255, a: key & 255, count,
  }));
  return { opaque, grey, colours };
}

// One fully-transparent value (grey or RGB) that no opaque pixel uses, or null.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v; else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// ---------- colour forms ----------
// A form: { type, bpp, plte?, trns?, data } where data is raw scanlines (no filter bytes).
function buildForms(rgba, w, h, info) {
  const { opaque, grey, colours } = info;
  const forms = [];
  const n = w * h;
  if (colours) {
    // Palette, two orders: transparent entries first, then by count desc, and by luminance.
    for (const order of ['count', 'luma']) {
      const cols = colours.slice();
      const transparent = cols.filter((c) => c.a < 255);
      const solid = cols.filter((c) => c.a === 255);
      if (order === 'count') solid.sort((a, b) => b.count - a.count);
      else solid.sort((a, b) => (0.2126 * a.r + 0.7152 * a.g + 0.0722 * a.b) - (0.2126 * b.r + 0.7152 * b.g + 0.0722 * b.b));
      transparent.sort((a, b) => b.count - a.count);
      const ordered = transparent.concat(solid);
      const index = new Map();
      ordered.forEach((c, i) => index.set((c.r << 24) | (c.g << 16) | (c.b << 8) | c.a, i));
      const data = new Uint8Array(n);
      for (let i = 0, d = 0; i < n; i++, d += 4) {
        data[i] = index.get((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]);
      }
      let lastOpaque = -1;
      ordered.forEach((c, i) => { if (c.a < 255) lastOpaque = i; });
      const trns = lastOpaque < 0 ? null : ordered.slice(0, lastOpaque + 1).map((c) => c.a);
      forms.push({
        type: 3, bpp: 1, order, data,
        plte: ordered.flatMap((c) => [c.r, c.g, c.b]), trns,
      });
    }
  }
  if (grey) {
    if (opaque) {
      const data = new Uint8Array(n);
      for (let i = 0, d = 0; i < n; i++, d += 4) data[i] = rgba[d];
      forms.push({ type: 0, bpp: 1, order: 'grey', data });
    } else {
      const data = new Uint8Array(n * 2);
      for (let i = 0, d = 0; i < n; i++, d += 4) { data[i * 2] = rgba[d]; data[i * 2 + 1] = rgba[d + 3]; }
      forms.push({ type: 4, bpp: 2, order: 'grey-alpha', data });
    }
  }
  // RGB / RGBA raw form.
  if (opaque) {
    const data = new Uint8Array(n * 3);
    for (let i = 0, d = 0; i < n; i++, d += 4) { data[i * 3] = rgba[d]; data[i * 3 + 1] = rgba[d + 1]; data[i * 3 + 2] = rgba[d + 2]; }
    forms.push({ type: 2, bpp: 3, order: 'rgb', data });
  } else {
    forms.push({ type: 6, bpp: 4, order: 'rgba', data: rgba.slice() });
  }
  // Single transparent key: drop the alpha channel, key the one transparent value via tRNS.
  const key = transparentKey(rgba, grey);
  if (key !== null) {
    if (grey) {
      const data = new Uint8Array(n);
      for (let i = 0, d = 0; i < n; i++, d += 4) data[i] = rgba[d];
      forms.push({ type: 0, bpp: 1, order: 'grey-trnskey', data, trns: [key & 255] });
    } else {
      const data = new Uint8Array(n * 3);
      for (let i = 0, d = 0; i < n; i++, d += 4) { data[i * 3] = rgba[d]; data[i * 3 + 1] = rgba[d + 1]; data[i * 3 + 2] = rgba[d + 2]; }
      forms.push({ type: 2, bpp: 3, order: 'rgb-trnskey', data, trns: [(key >> 16) & 255, (key >> 8) & 255, key & 255] });
    }
  }
  return forms;
}

// ---------- filters ----------
function filterRow(row, prev, bpp, f) {
  const out = new Uint8Array(row.length);
  for (let i = 0; i < row.length; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = i >= bpp && prev ? prev[i - bpp] : 0;
    let p = row[i];
    if (f === 1) p -= a;
    else if (f === 2) p -= b;
    else if (f === 3) p -= (a + b) >> 1;
    else if (f === 4) {
      const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
      p -= pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    }
    out[i] = p & 255;
  }
  return out;
}
function signedSum(buf) {
  let s = 0;
  for (let i = 0; i < buf.length; i++) { const v = buf[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
function filterImage(form, w, h, strategy) {
  const { data, bpp } = form;
  const stride = w * bpp;
  const out = new Uint8Array(h * (stride + 1));
  // Trial rows reused across rows (one per filter type), plus a shared pair-seen table.
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trial[t][0] = t;
  const seen = new Uint32Array(65536);
  let stamp = 0;
  let prev = null;
  for (let y = 0; y < h; y++) {
    const row = data.subarray(y * stride, (y + 1) * stride);
    const at = y * (stride + 1);
    let f;
    if (strategy === 'none') f = 0;
    else if (strategy === 'sub') f = 1;
    else if (strategy === 'up') f = 2;
    else if (strategy === 'paeth') f = 4;
    else {
      let best = Infinity;
      for (let cand = 0; cand < 5; cand++) {
        const fr = filterRow(row, prev, bpp, cand);
        trial[cand].set(fr, 1);
        let cost;
        if (strategy === 'minsum') cost = signedSum(fr);
        else if (strategy === 'pairs') {
          stamp++;
          let distinct = 0;
          for (let i = 0; i + 1 < fr.length; i++) {
            const k = (fr[i] << 8) | fr[i + 1];
            if (seen[k] !== stamp) { seen[k] = stamp; distinct++; }
          }
          cost = distinct;
        } else { // brute: weigh the row alone, the 32 KiB written before it as its dictionary.
          const before = out.subarray(Math.max(0, at - 32768), at);
          cost = before.length === 0
            ? deflateSync(trial[cand], { level: 4, memLevel: 9 }).length
            : deflateSync(trial[cand], { level: 4, memLevel: 9, dictionary: before }).length;
        }
        if (cost < best) { best = cost; f = cand; }
      }
    }
    const fr = filterRow(row, prev, bpp, f);
    out[at] = f;
    out.set(fr, at + 1);
    prev = row;
  }
  return out;
}

// ---------- PNG write ----------
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), Buffer.from(data)])), 8 + data.length);
  return out;
}
function pngOf(form, w, h, filtered, level) {
  return pngOfStream(form, w, h, deflateSync(filtered, { level, memLevel: 9 }));
}
function pngOfStream(form, w, h, idat) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = form.type; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
  if (form.type === 3) parts.push(chunk('PLTE', Uint8Array.from(form.plte)));
  if (form.trns) {
    if (form.type === 3) parts.push(chunk('tRNS', Uint8Array.from(form.trns)));
    else if (form.type === 0) {
      const t = Buffer.alloc(2); t.writeUInt16BE(form.trns[0], 0);
      parts.push(chunk('tRNS', t));
    } else if (form.type === 2) {
      const t = Buffer.alloc(6);
      t.writeUInt16BE(form.trns[0], 0); t.writeUInt16BE(form.trns[1], 2); t.writeUInt16BE(form.trns[2], 4);
      parts.push(chunk('tRNS', t));
    }
  }
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return Buffer.concat(parts);
}

// ---------- per-image squeeze ----------
function squeezeOne(rgba, w, h) {
  const info = analyse(rgba);
  const forms = buildForms(rgba, w, h, info);
  let best = null;
  for (const form of forms) {
    // Skip the RGB/RGBA raw form when a palette form exists: a palette holds it in a
    // third of the bytes or less, so the raw form cannot win.
    if (info.colours && (form.type === 2 || form.type === 6)) continue;
    // Palette forms: filters rarely help index data — try none, minimum-sum and brute
    // force only. Channel forms: the full set minus the fixed Sub/Up (per-row adaptive
    // choice dominates them). Every candidate is weighed at level 9, the level it ships at.
    const strategies = form.type === 3
      ? ['none', 'minsum', 'brute']
      : ['none', 'paeth', 'minsum', 'pairs', 'brute'];
    for (const strategy of strategies) {
      const filtered = filterImage(form, w, h, strategy);
      const png = pngOf(form, w, h, filtered, 9);
      if (process.env.SQUEEZE_DEBUG) console.error(`  cand type=${form.type} ${form.order} ${strategy}: lvl9=${png.length}`);
      if (!best || png.length < best.png.length) best = { png, form, strategy, filtered };
    }
  }
  // Winner's stream: three zlib configs (level 9, level 9 filtered, level 6); keep the
  // smallest stream for the same filtered data.
  const f = best.filtered;
  let stream = deflateSync(f, { level: 9, memLevel: 9 });
  for (const opts of [{ level: 9, memLevel: 9, strategy: constants.Z_FILTERED }, { level: 6, memLevel: 8 }]) {
    const s = deflateSync(f, opts);
    if (s.length < stream.length) stream = s;
  }
  best.png = pngOfStream(best.form, w, h, stream);
  return best;
}

// ---------- main ----------
for (const id of readdirSync(IN_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(IN_DIR, id, 'image.png'))));
  const best = squeezeOne(image.rgba, image.width, image.height);
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  writeFileSync(join(OUT_DIR, id, 'image.png'), best.png);
  console.log(`${id}: type=${best.form.type} ${best.form.order} filter=${best.strategy} bytes=${best.png.length}`);
}
