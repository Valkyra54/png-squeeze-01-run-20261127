// png-squeeze-01-run-20261127 — a lossless PNG squeezer.
//
// One run reads /input/<id>/image.png (1280x720 RGBA, 8-bit) for ids i001..i008
// and writes /output/<id>/image.png holding the same pixels in as few bytes
// as possible. Every pixel's RGBA must decode exactly, including the colours
// of fully transparent pixels.
//
// Method, per instance, every decision taken from the pixels themselves:
//   1. decode the input PNG to RGBA with the decoder below;
//   2. analyse the pixels: opaque? grey? how many distinct colours? is there
//      one transparent key colour that no opaque pixel uses?
//   3. build the candidate forms the analysis supports: palette (two orders),
//      grey, RGB, grey+alpha, RGBA;
//   4. filter each candidate with each of its listed filter choices
//      (single filters, per-row least-signed-sum, per-row fewest-distinct-
//      byte-pairs, and per-row brute force with a level-4 deflate trial);
//   5. screen every filtered candidate cheaply at zlib level 6, then encode
//      the best two with zlib level 9 (memLevel 8 and 9, default and filtered
//      strategies) and, for palette/grey forms only, with banded deflate —
//      one zlib stream, Z_SYNC_FLUSH between bands of 45/90/180/360 rows so
//      each band gets a fresh dynamic Huffman tree — and keep the smallest
//      complete file, palette and transparency chunks included;
//   6. decode the written file with the same decoder and compare every pixel;
//      on any mismatch write the input file instead (an exact 0-point answer
//      beats an invalid one).
//
// Determinism: no clock reads, no randomness, no environment reads, no
// iteration over object keys. Every tie-break is "first smallest wins" under
// an explicit total order. The work per instance is a fixed list of
// candidates, so the whole run costs a fixed amount of work on any machine.

import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, createDeflate, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// CRC-32 (the PNG polynomial), built once at load from a fixed loop.
// ---------------------------------------------------------------------------

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

// ---------------------------------------------------------------------------
// PNG decoding to RGBA. Accepts bit depth 8, non-interlaced, colour types
// 0, 2, 3, 4, 6, and only the chunks IHDR, PLTE, tRNS, IDAT, IEND.
// Throws on anything malformed; the caller falls back to copying the input.
// ---------------------------------------------------------------------------

function paethPredict(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

interface Decoded {
  w: number;
  h: number;
  rgba: Buffer;
}

function bytesPerPixel(colourType: number): number {
  if (colourType === 0) return 1;
  if (colourType === 2) return 3;
  if (colourType === 3) return 1;
  if (colourType === 4) return 2;
  return 4; // colour type 6
}

function decodePng(buf: Buffer): Decoded {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (buf[i] !== sig[i]) throw new Error('bad signature');
  let pos = 8;
  let w = 0;
  let h = 0;
  let colourType = 6;
  let plte: Buffer | null = null;
  let trns: Buffer | null = null;
  const idatParts: Buffer[] = [];
  let sawIhdr = false;
  let sawIend = false;
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    if (pos + 12 + len > buf.length) throw new Error('chunk overruns file');
    const data = buf.subarray(pos + 8, pos + 8 + len);
    const wantCrc = buf.readUInt32BE(pos + 8 + len);
    if (crc32(buf, pos + 4, pos + 8 + len) !== wantCrc) throw new Error('bad CRC in ' + type);
    if (type === 'IHDR') {
      if (sawIhdr) throw new Error('two IHDR');
      sawIhdr = true;
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      if (data[8] !== 8) throw new Error('bit depth is not 8');
      colourType = data[9];
      if (colourType !== 0 && colourType !== 2 && colourType !== 3 && colourType !== 4 && colourType !== 6) {
        throw new Error('colour type not accepted');
      }
      if (data[10] !== 0 || data[11] !== 0) throw new Error('compression/filter method');
      if (data[12] !== 0) throw new Error('interlaced');
    } else if (type === 'PLTE') {
      plte = Buffer.from(data);
    } else if (type === 'tRNS') {
      trns = Buffer.from(data);
    } else if (type === 'IDAT') {
      idatParts.push(Buffer.from(data));
    } else if (type === 'IEND') {
      sawIend = true;
      if (len !== 0) throw new Error('IEND not empty');
      break;
    } else {
      throw new Error('chunk not accepted: ' + type);
    }
    pos += 12 + len;
  }
  if (!sawIhdr || !sawIend) throw new Error('missing IHDR or IEND');
  if (colourType === 3 && plte === null) throw new Error('palette image without PLTE');
  const bpp = bytesPerPixel(colourType);
  const stride = w * bpp;
  const raw = inflateSync(Buffer.concat(idatParts));
  if (raw.length !== h * (stride + 1)) throw new Error('inflated size mismatch');
  // Unfilter.
  const plane = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const up = y > 0 ? plane.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const v = raw[src + x];
      const left = x >= bpp ? plane[dst + x - bpp] : 0;
      const above = up !== null ? up[x] : 0;
      const upperLeft = x >= bpp && up !== null ? up[x - bpp] : 0;
      let recon = v;
      if (filter === 1) recon = (v + left) & 0xff;
      else if (filter === 2) recon = (v + above) & 0xff;
      else if (filter === 3) recon = (v + ((left + above) >> 1)) & 0xff;
      else if (filter === 4) recon = (v + paethPredict(left, above, upperLeft)) & 0xff;
      else if (filter !== 0) throw new Error('filter byte out of range');
      plane[dst + x] = recon;
    }
  }
  // Convert the plane to RGBA.
  const rgba = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const d = i * 4;
    if (colourType === 0) {
      const g = plane[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = 255;
      if (trns !== null && trns.length >= 2 && g === trns[1]) rgba[d + 3] = 0;
    } else if (colourType === 2) {
      const s = i * 3;
      rgba[d] = plane[s];
      rgba[d + 1] = plane[s + 1];
      rgba[d + 2] = plane[s + 2];
      rgba[d + 3] = 255;
      if (trns !== null && trns.length >= 6 && plane[s] === trns[1] && plane[s + 1] === trns[3] && plane[s + 2] === trns[5]) {
        rgba[d + 3] = 0;
      }
    } else if (colourType === 3) {
      const idx = plane[i];
      if (plte === null || idx * 3 + 2 >= plte.length) throw new Error('palette index out of range');
      rgba[d] = plte[idx * 3];
      rgba[d + 1] = plte[idx * 3 + 1];
      rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    } else if (colourType === 4) {
      const s = i * 2;
      rgba[d] = plane[s];
      rgba[d + 1] = plane[s];
      rgba[d + 2] = plane[s];
      rgba[d + 3] = plane[s + 1];
    } else {
      const s = i * 4;
      rgba[d] = plane[s];
      rgba[d + 1] = plane[s + 1];
      rgba[d + 2] = plane[s + 2];
      rgba[d + 3] = plane[s + 3];
    }
  }
  return { w, h, rgba };
}

// ---------------------------------------------------------------------------
// Pixel analysis, in one pass. Everything the form choice needs is derived
// here from the pixels, never from the instance id or an assumed theme.
// ---------------------------------------------------------------------------

interface ColourEntry {
  count: number;
  first: number;
  r: number;
  g: number;
  b: number;
  a: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Map<number, ColourEntry>;
  keyRgb: number; // -1 when there is no single transparent key colour
}

function analyse(rgba: Buffer): Analysis {
  const colours = new Map<number, ColourEntry>();
  let opaque = true;
  let grey = true;
  let keyRgb = -1;
  let keyOk = true;
  let sawTransparent = false;
  const n = rgba.length / 4;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (r !== g || g !== b) grey = false;
    const rgb = ((r << 16) | (g << 8) | b) >>> 0;
    if (a !== 255) {
      opaque = false;
      sawTransparent = true;
      if (a === 0) {
        if (keyRgb === -1) keyRgb = rgb;
        else if (rgb !== keyRgb) keyOk = false;
      } else {
        keyOk = false;
      }
    } else if (keyRgb !== -1 && rgb === keyRgb) {
      keyOk = false;
    }
    if (colours.size < 257) {
      const key = (((r << 24) | (g << 16) | (b << 8) | a) >>> 0) as number;
      const entry = colours.get(key);
      if (entry === undefined) {
        colours.set(key, { count: 1, first: i, r, g, b, a });
      } else {
        entry.count++;
      }
    }
  }
  // The in-loop check above only catches an opaque pixel using the key's RGB
  // when it appears after the first transparent pixel set the key; one seen
  // earlier would slip through, and a tRNS-key form would then flip its
  // alpha. Re-scan once to close that gap.
  if (keyRgb !== -1 && keyOk) {
    for (let i = 0; i < n; i++) {
      if (rgba[i * 4 + 3] === 255) {
        const rgb = ((rgba[i * 4] << 16) | (rgba[i * 4 + 1] << 8) | rgba[i * 4 + 2]) >>> 0;
        if (rgb === keyRgb) {
          keyOk = false;
          break;
        }
      }
    }
  }
  return { opaque, grey, colours, keyRgb: sawTransparent && keyOk && keyRgb !== -1 ? keyRgb : -1 };
}

// ---------------------------------------------------------------------------
// Candidate forms. A form is one colour type with its unfiltered plane data
// and its palette / transparency chunks, plus the filter choices to try.
// ---------------------------------------------------------------------------

interface Form {
  w: number;
  h: number;
  colourType: number;
  bpp: number;
  stride: number;
  plte: Buffer | null;
  trns: Buffer | null;
  raw: Buffer;
  choices: (number | string)[];
}

function luminance(r: number, g: number, b: number): number {
  return 299 * r + 587 * g + 114 * b;
}

function paletteForm(dec: Decoded, an: Analysis, order: string): Form {
  const entries: ColourEntry[] = [];
  for (const entry of an.colours.values()) entries.push(entry);
  if (order === 'count') {
    entries.sort((x, y) => y.count - x.count || x.first - y.first);
  } else {
    entries.sort((x, y) => {
      const xt = x.a === 0 ? 0 : 1;
      const yt = y.a === 0 ? 0 : 1;
      if (xt !== yt) return xt - yt;
      const lx = luminance(x.r, x.g, x.b);
      const ly = luminance(y.r, y.g, y.b);
      if (lx !== ly) return lx - ly;
      if (y.count !== x.count) return y.count - x.count;
      return x.first - y.first;
    });
  }
  const indexOf = new Map<number, number>();
  const plte = Buffer.alloc(entries.length * 3);
  let lastAlpha = -1;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const key = (((e.r << 24) | (e.g << 16) | (e.b << 8) | e.a) >>> 0) as number;
    indexOf.set(key, i);
    plte[i * 3] = e.r;
    plte[i * 3 + 1] = e.g;
    plte[i * 3 + 2] = e.b;
    if (e.a !== 255) lastAlpha = i;
  }
  const trns = lastAlpha >= 0 ? Buffer.from(entries.slice(0, lastAlpha + 1).map((e) => e.a)) : null;
  const raw = Buffer.alloc(dec.w * dec.h);
  const n = dec.w * dec.h;
  for (let i = 0; i < n; i++) {
    const key = (((dec.rgba[i * 4] << 24) | (dec.rgba[i * 4 + 1] << 16) | (dec.rgba[i * 4 + 2] << 8) | dec.rgba[i * 4 + 3]) >>> 0) as number;
    const idx = indexOf.get(key);
    raw[i] = idx === undefined ? 0 : idx;
  }
  const choices: (number | string)[] = order === 'count' ? [0] : [0, 'minsum', 'brute'];
  return { w: dec.w, h: dec.h, colourType: 3, bpp: 1, stride: dec.w, plte, trns, raw, choices };
}

function greyForm(dec: Decoded, an: Analysis): Form {
  const raw = Buffer.alloc(dec.w * dec.h);
  const n = dec.w * dec.h;
  for (let i = 0; i < n; i++) raw[i] = dec.rgba[i * 4];
  if (an.opaque || an.keyRgb !== -1) {
    let trns: Buffer | null = null;
    if (an.keyRgb !== -1) {
      trns = Buffer.from([0, an.keyRgb & 0xff]);
    }
    return { w: dec.w, h: dec.h, colourType: 0, bpp: 1, stride: dec.w, plte: null, trns, raw, choices: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] };
  }
  const raw2 = Buffer.alloc(dec.w * dec.h * 2);
  for (let i = 0; i < n; i++) {
    raw2[i * 2] = dec.rgba[i * 4];
    raw2[i * 2 + 1] = dec.rgba[i * 4 + 3];
  }
  return { w: dec.w, h: dec.h, colourType: 4, bpp: 2, stride: dec.w * 2, plte: null, trns: null, raw: raw2, choices: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] };
}

function colourForm(dec: Decoded, an: Analysis): Form {
  const n = dec.w * dec.h;
  if (an.opaque || an.keyRgb !== -1) {
    const raw = Buffer.alloc(n * 3);
    for (let i = 0; i < n; i++) {
      raw[i * 3] = dec.rgba[i * 4];
      raw[i * 3 + 1] = dec.rgba[i * 4 + 1];
      raw[i * 3 + 2] = dec.rgba[i * 4 + 2];
    }
    let trns: Buffer | null = null;
    if (an.keyRgb !== -1) {
      trns = Buffer.from([0, (an.keyRgb >> 16) & 0xff, 0, (an.keyRgb >> 8) & 0xff, 0, an.keyRgb & 0xff]);
    }
    return { w: dec.w, h: dec.h, colourType: 2, bpp: 3, stride: dec.w * 3, plte: null, trns, raw, choices: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] };
  }
  const raw = Buffer.alloc(n * 4);
  dec.rgba.copy(raw);
  return { w: dec.w, h: dec.h, colourType: 6, bpp: 4, stride: dec.w * 4, plte: null, trns: null, raw, choices: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] };
}

function buildForms(dec: Decoded, an: Analysis): Form[] {
  if (an.colours.size <= 256) {
    const forms = [paletteForm(dec, an, 'count'), paletteForm(dec, an, 'luminance')];
    // A grey image with few colours is also tried as grey: palette indices
    // are ordered by count, which destroys the spatial smoothness of grey
    // values, so the grey form can compress better (measured on practice:
    // grey beats palette on both grey flat images).
    if (an.grey) forms.push(greyForm(dec, an));
    return forms;
  }
  if (an.grey) return [greyForm(dec, an)];
  return [colourForm(dec, an)];
}

// ---------------------------------------------------------------------------
// Filtering. One row is filtered with one of the five PNG filters; the
// adaptive choices pick a filter per row.
// ---------------------------------------------------------------------------

function filterRowInto(raw: Buffer, src: number, stride: number, bpp: number, prev: Buffer | null, type: number, out: Buffer, dst: number): void {
  for (let x = 0; x < stride; x++) {
    const v = raw[src + x];
    const left = x >= bpp ? raw[src + x - bpp] : 0;
    const above = prev !== null ? prev[x] : 0;
    const upperLeft = x >= bpp && prev !== null ? prev[x - bpp] : 0;
    let f = v;
    if (type === 1) f = (v - left) & 0xff;
    else if (type === 2) f = (v - above) & 0xff;
    else if (type === 3) f = (v - ((left + above) >> 1)) & 0xff;
    else if (type === 4) f = (v - paethPredict(left, above, upperLeft)) & 0xff;
    out[dst + x] = f;
  }
}

function signedSum(buf: Buffer, off: number, len: number): number {
  let s = 0;
  for (let i = 0; i < len; i++) {
    const v = buf[off + i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Distinct adjacent byte pairs, counted with a generation-stamped table
// instead of a Set, so no allocation happens per row.
const PAIR_MARKS = new Uint32Array(65536);
let pairGen = 0;

function distinctPairs(buf: Buffer, off: number, len: number): number {
  pairGen++;
  if (pairGen === 0xffffffff) {
    PAIR_MARKS.fill(0);
    pairGen = 1;
  }
  let count = 0;
  for (let i = 0; i + 1 < len; i++) {
    const k = (buf[off + i] << 8) | buf[off + i + 1];
    if (PAIR_MARKS[k] !== pairGen) {
      PAIR_MARKS[k] = pairGen;
      count++;
    }
  }
  return count;
}

function filterImage(form: Form, h: number, choice: number | string): Buffer {
  const stride = form.stride;
  const raw = form.raw;
  const out = Buffer.alloc(h * (stride + 1));
  if (typeof choice === 'number') {
    for (let y = 0; y < h; y++) {
      const dst = y * (stride + 1);
      out[dst] = choice;
      const prev = y > 0 ? raw.subarray((y - 1) * stride, y * stride) : null;
      filterRowInto(raw, y * stride, stride, form.bpp, prev, choice, out, dst + 1);
    }
    return out;
  }
  // Adaptive choices: try all five filters for each row and keep the best.
  const trial = Buffer.alloc(5 * stride);
  const trialScratch = Buffer.alloc(32768 + stride + 1);
  for (let y = 0; y < h; y++) {
    const dst = y * (stride + 1);
    const prev = y > 0 ? raw.subarray((y - 1) * stride, y * stride) : null;
    for (let t = 0; t < 5; t++) filterRowInto(raw, y * stride, stride, form.bpp, prev, t, trial, t * stride);
    let bestType = 0;
    let bestScore = Infinity;
    if (choice === 'minsum') {
      for (let t = 0; t < 5; t++) {
        const s = signedSum(trial, t * stride, stride);
        if (s < bestScore) {
          bestScore = s;
          bestType = t;
        }
      }
    } else if (choice === 'pairs') {
      for (let t = 0; t < 5; t++) {
        const s = distinctPairs(trial, t * stride, stride);
        if (s < bestScore) {
          bestScore = s;
          bestType = t;
        }
      }
    } else {
      // Brute force: compress the 32 KiB written before this row plus the
      // candidate row with zlib level 4, and keep the smallest total. The
      // context is identical for all five trials of a row, so it is copied
      // into the scratch buffer once per row, not once per trial.
      const written = y * (stride + 1);
      const ctxLen = Math.min(32768, written);
      const ctxStart = written - ctxLen;
      out.copy(trialScratch, 0, ctxStart, written);
      for (let t = 0; t < 5; t++) {
        trialScratch[ctxLen] = t;
        trial.copy(trialScratch, ctxLen + 1, t * stride, (t + 1) * stride);
        const z = deflateSync(trialScratch.subarray(0, ctxLen + stride + 1), { level: 4 });
        if (z.length < bestScore) {
          bestScore = z.length;
          bestType = t;
        }
      }
    }
    out[dst] = bestType;
    trial.copy(out, dst + 1, bestType * stride, (bestType + 1) * stride);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Encoding: one complete PNG file from a form and a zlib stream.
// ---------------------------------------------------------------------------

function pngFile(form: Form, z: Buffer): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(form.w, 0);
  ihdr.writeUInt32BE(form.h, 4);
  ihdr[8] = 8;
  ihdr[9] = form.colourType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const parts: Buffer[] = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  if (form.plte !== null) parts.push(chunk('PLTE', form.plte));
  if (form.trns !== null) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', z));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// Compress `data` (rows of `rowBytes` bytes) in horizontal bands of
// `bandRows` rows, flushing with Z_SYNC_FLUSH between bands so each band
// gets a fresh dynamic Huffman tree, inside one zlib stream.
async function bandedDeflate(data: Buffer, rowBytes: number, bandRows: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const d = createDeflate({ level: 9, memLevel: 8 });
    const chunks: Buffer[] = [];
    d.on('data', (c: Buffer) => chunks.push(c));
    d.on('error', reject);
    d.on('end', () => resolve(Buffer.concat(chunks)));
    const rows = data.length / rowBytes;
    let i = 0;
    const step = () => {
      if (i >= rows) {
        d.end();
        return;
      }
      const end = Math.min(rows, i + bandRows);
      d.write(data.subarray(i * rowBytes, end * rowBytes), () => {
        i = end;
        if (i < rows) d.flush(constants.Z_SYNC_FLUSH, step);
        else d.end();
      });
    };
    step();
  });
}

async function squeezeOne(dec: Decoded): Promise<Buffer | null> {
  const an = analyse(dec.rgba);
  const forms = buildForms(dec, an);
  interface Cand {
    form: Form;
    filtered: Buffer;
    screenLen: number;
    singleLen: number;
  }
  // Screen every candidate cheaply at zlib level 6. Level 9 is roughly
  // four times slower, so only the screened leaders get the expensive
  // encodings; the level-6 ranking is the screen the measured pipeline used.
  const cands: Cand[] = [];
  for (const form of forms) {
    for (const choice of form.choices) {
      const filtered = filterImage(form, dec.h, choice);
      const z = deflateSync(filtered, { level: 6, memLevel: 8 });
      cands.push({ form, filtered, screenLen: pngFile(form, z).length, singleLen: Infinity });
    }
  }
  // Stable sort by screened size: insertion order (forms then choices, both
  // fixed) breaks ties, so the order is deterministic.
  cands.sort((a, b) => a.screenLen - b.screenLen);
  let best: Buffer | null = null;
  let bestLen = Infinity;
  const leaders = cands.slice(0, 2);
  for (const cand of leaders) {
    const singles: Buffer[] = [
      deflateSync(cand.filtered, { level: 9, memLevel: 8 }),
      deflateSync(cand.filtered, { level: 9, memLevel: 8, strategy: constants.Z_FILTERED }),
      deflateSync(cand.filtered, { level: 9, memLevel: 9 }),
    ];
    for (const z of singles) {
      const file = pngFile(cand.form, z);
      if (file.length < cand.singleLen) cand.singleLen = file.length;
      if (file.length < bestLen) {
        bestLen = file.length;
        best = file;
      }
    }
  }
  // Banded deflate for the best single-stream candidate, and for the second
  // leader too when it is nearly tied (within 0.5%), since banding gains
  // differ per candidate and a near tie can flip. Banding is skipped for
  // RGB/RGBA forms (colour types 2 and 6): it gains almost nothing there
  // (measured ~2,500 points on practice) while costing ~5 s of wall time,
  // and the 60 s wall is the hard limit.
  const singleBestLen = leaders.length > 0 ? Math.min(leaders[0].singleLen, leaders[1] === undefined ? Infinity : leaders[1].singleLen) : Infinity;
  for (const cand of leaders) {
    if (cand.form.colourType === 2 || cand.form.colourType === 6) continue;
    if (cand.singleLen > singleBestLen * 1.005 && cand !== leaders[0]) continue;
    const rowBytes = cand.form.stride + 1;
    for (const band of [45, 90, 180, 360]) {
      const z = await bandedDeflate(cand.filtered, rowBytes, band);
      const file = pngFile(cand.form, z);
      if (file.length < bestLen) {
        bestLen = file.length;
        best = file;
      }
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Main: one run over every instance in /input, writing /output/<id>/image.png.
// ---------------------------------------------------------------------------

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const INPUT_DIR = '/input';
const OUTPUT_DIR = '/output';

const ids = readdirSync(INPUT_DIR).sort();
for (const id of ids) {
  const inPath = join(INPUT_DIR, id, 'image.png');
  const outDir = join(OUTPUT_DIR, id);
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, 'image.png');
  let inputBytes: Buffer;
  try {
    inputBytes = readFileSync(inPath);
  } catch (e) {
    console.error(id, 'read failed:', errMsg(e));
    continue;
  }
  let decoded: Decoded | null = null;
  try {
    decoded = decodePng(inputBytes);
  } catch (e) {
    console.error(id, 'decode failed:', errMsg(e));
    decoded = null;
  }
  if (decoded === null) {
    writeFileSync(outPath, inputBytes);
    continue;
  }
  let best: Buffer | null = null;
  try {
    best = await squeezeOne(decoded);
  } catch (e) {
    console.error(id, 'squeeze failed:', errMsg(e));
    best = null;
  }
  if (best === null) {
    console.error(id, 'no candidate');
    writeFileSync(outPath, inputBytes);
    continue;
  }
  let ok = false;
  try {
    const check = decodePng(best);
    ok = check.w === decoded.w && check.h === decoded.h && check.rgba.equals(decoded.rgba);
  } catch (e) {
    console.error(id, 'verify decode failed:', errMsg(e));
    ok = false;
  }
  console.error(id, 'best', best.length, 'verified', ok);
  writeFileSync(outPath, ok ? best : inputBytes);
}
