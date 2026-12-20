// Brand icon generator: renders the NexaMint POS logo (gradient rounded
// square + white receipt, matching .brand-mark in global.css) to PNG/ICO
// at build time. Binary icons are generated, never committed, so the repo
// stays text-only and every build ships identical icons.
// No dependencies: PNG encoding via node:zlib, drawing via supersampling.
import { deflateSync } from "node:zlib";

// Gradient stops from .brand-mark: linear-gradient(135deg, teal, blue 58%, orange)
const STOPS = [
  [0, [15, 118, 110]], // #0f766e
  [0.58, [29, 78, 216]], // #1d4ed8
  [1, [249, 115, 22]], // #f97316
];
const WHITE = [248, 250, 252];
const LINE_COLORS = [
  [15, 118, 110],
  [29, 78, 216],
  [249, 115, 22],
];

function gradientAt(t) {
  for (let i = 1; i < STOPS.length; i++) {
    if (t <= STOPS[i][0]) {
      const [t0, c0] = STOPS[i - 1];
      const [t1, c1] = STOPS[i];
      const f = (t - t0) / (t1 - t0);
      return c0.map((v, k) => Math.round(v + (c1[k] - v) * f));
    }
  }
  return STOPS[STOPS.length - 1][1];
}

// Design space is 512x512. Receipt body with a zigzag (perforated) bottom.
const RECEIPT = { x0: 156, x1: 356, y0: 104, y1: 388, tooth: 20, radius: 20 };
const LINES = [
  { x0: 192, x1: 320, y: 176 },
  { x0: 192, x1: 288, y: 240 },
  { x0: 192, x1: 320, y: 304 },
];
const LINE_H = 26;

function inRoundedRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

function inReceipt(x, y) {
  const { x0, x1, y0, y1, tooth, radius } = RECEIPT;
  if (x < x0 || x > x1 || y < y0 || y > y1 + tooth) return false;
  if (y <= y1) {
    // rounded top corners only
    if (y < y0 + radius) {
      const cx = x < x0 + radius ? x0 + radius : x > x1 - radius ? x1 - radius : x;
      return (x - cx) ** 2 + (y - (y0 + radius)) ** 2 <= radius * radius;
    }
    return true;
  }
  // zigzag bottom: teeth of width (x1-x0)/5 alternating down/up
  const teeth = 10;
  const w = (x1 - x0) / teeth;
  const phase = ((x - x0) % w) / w; // 0..1 within a tooth
  const edge = y1 + tooth * (phase < 0.5 ? phase * 2 : (1 - phase) * 2);
  return y <= edge;
}

function sample(x, y, maskable) {
  // Returns [r,g,b,a] in design space. Maskable icons are full-bleed with
  // the artwork inside the central 80% safe zone.
  let dx = x;
  let dy = y;
  if (maskable) {
    dx = 256 + (x - 256) / 0.8;
    dy = 256 + (y - 256) / 0.8;
  }
  const inBg = maskable
    ? x >= 0 && x <= 512 && y >= 0 && y <= 512
    : inRoundedRect(dx, dy, 0, 0, 512, 512, 112);
  if (!inBg) return [0, 0, 0, 0];
  const [r, g, b] = gradientAt((dx + dy) / 1024);
  if (!inReceipt(dx, dy)) return [r, g, b, 255];
  for (let i = 0; i < LINES.length; i++) {
    const l = LINES[i];
    if (inRoundedRect(dx, dy, l.x0, l.y - LINE_H / 2, l.x1, l.y + LINE_H / 2, LINE_H / 2)) {
      return [...LINE_COLORS[i], 255];
    }
  }
  return [...WHITE, 255];
}

export function renderIconRgba(size, { maskable = false } = {}) {
  const SS = size <= 64 ? 8 : 4; // supersampling factor for antialiasing
  const out = new Uint8Array(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const dx = ((px + (sx + 0.5) / SS) / size) * 512;
          const dy = ((py + (sy + 0.5) / SS) / size) * 512;
          const [sr, sg, sb, sa] = sample(dx, dy, maskable);
          r += sr * sa;
          g += sg * sa;
          b += sb * sa;
          a += sa;
        }
      }
      const n = SS * SS;
      const i = (py * size + px) * 4;
      out[i + 3] = Math.round(a / n);
      if (a > 0) {
        out[i] = Math.round(r / a);
        out[i + 1] = Math.round(g / a);
        out[i + 2] = Math.round(b / a);
      }
    }
  }
  return out;
}

// --- minimal PNG encoder (RGBA, filter-none rows) ---
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

export function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    raw.set(rgba.subarray(y * size * 4, (y + 1) * size * 4), y * (size * 4 + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

export function iconPng(size, opts) {
  return encodePng(size, renderIconRgba(size, opts));
}

// ICO with PNG-compressed entries (supported by all modern browsers).
export function iconIco(sizes = [16, 32, 48]) {
  const images = sizes.map((s) => iconPng(s));
  const header = Buffer.alloc(6 + sizes.length * 16);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(sizes.length, 4);
  let offset = header.length;
  sizes.forEach((s, i) => {
    const e = 6 + i * 16;
    header[e] = s >= 256 ? 0 : s;
    header[e + 1] = s >= 256 ? 0 : s;
    header[e + 2] = 0; // palette
    header[e + 3] = 0; // reserved
    header.writeUInt16LE(1, e + 4); // planes
    header.writeUInt16LE(32, e + 6); // bits per pixel
    header.writeUInt32LE(images[i].length, e + 8);
    header.writeUInt32LE(offset, e + 12);
    offset += images[i].length;
  });
  return Buffer.concat([header, ...images]);
}

export const ICON_FILES = [
  { fileName: "favicon.ico", contentType: "image/x-icon", make: () => iconIco() },
  { fileName: "apple-touch-icon.png", contentType: "image/png", make: () => iconPng(180) },
  { fileName: "icon-192.png", contentType: "image/png", make: () => iconPng(192) },
  { fileName: "icon-512.png", contentType: "image/png", make: () => iconPng(512) },
  {
    fileName: "icon-maskable-512.png",
    contentType: "image/png",
    make: () => iconPng(512, { maskable: true }),
  },
];

// Vite plugin: emit icons into dist and serve them in dev/preview.
export function brandIconsPlugin() {
  const cache = new Map();
  const get = (file) => {
    if (!cache.has(file.fileName)) cache.set(file.fileName, file.make());
    return cache.get(file.fileName);
  };
  const serve = (server) => {
    server.middlewares.use((req, res, next) => {
      const file = ICON_FILES.find((f) => req.url === `/${f.fileName}`);
      if (!file) return next();
      res.setHeader("Content-Type", file.contentType);
      res.end(get(file));
    });
  };
  return {
    name: "nexamint-brand-icons",
    generateBundle() {
      for (const file of ICON_FILES) {
        this.emitFile({ type: "asset", fileName: file.fileName, source: get(file) });
      }
    },
    configureServer: serve,
    configurePreviewServer: serve,
  };
}
