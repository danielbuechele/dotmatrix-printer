// Renders the social preview card (social.png, 1200×630) by actually printing it:
// the card is drawn as an SVG, sampled by the real driver (thresholded title,
// dithered picture), printed by the real printer simulation, and the resulting
// impacts are rasterised the same way the WebGL renderer does (coverage + depth).
//
// Run: npx tsx tools/og-image.ts   (needs `sharp`: npm i -D sharp)
import { createRequire } from 'node:module';
import { defaultSettings, HEADS, MM, PRINTERS } from '../src/config';
import { drive, DriverOptions } from '../src/driver/driver';
import { PrinterSim } from '../src/printer/printer';
import { ImpactStore, IMPACT_FLOATS } from '../src/printer/impacts';
import type { RasterSource, Raster } from '../src/source/document';

const require = createRequire(import.meta.url);
let sharp: any;
try { sharp = require('sharp'); } catch { sharp = require('/usr/local/lib/node_modules_global/lib/node_modules/sharp'); }

const OUT_W = 1200, OUT_H = 630, S = 300; // px per inch in the card → 4.0 × 2.1 in of paper
const PAPER_W = OUT_W / S, PAPER_H = OUT_H / S;
const SRC_DPI = 576;

// --- the card as two layers: line art (title, rules) and a picture (shaded sphere)
const textSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${PAPER_W * SRC_DPI}" height="${PAPER_H * SRC_DPI}" viewBox="0 0 ${PAPER_W} ${PAPER_H}">
  <rect width="100%" height="100%" fill="#fff"/>
  <g font-family="Nimbus Mono PS, Liberation Mono, monospace" font-weight="bold" fill="#000">
    <text x="0.55" y="0.80" font-size="0.36">DOT MATRIX</text>
    <text x="0.55" y="1.22" font-size="0.36">PRINTER</text>
  </g>
  <rect x="0.55" y="1.38" width="2.1" height="0.014" fill="#000"/>
  <g font-family="Nimbus Mono PS, Liberation Mono, monospace" font-weight="bold" fill="#000" font-size="0.18">
    <text x="0.55" y="1.70">Simulated pin by pin</text>
  </g>
</svg>`;
const picSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${PAPER_W * SRC_DPI}" height="${PAPER_H * SRC_DPI}" viewBox="0 0 ${PAPER_W} ${PAPER_H}">
  <defs>
    <radialGradient id="g" cx="0.36" cy="0.32" r="0.75">
      <stop offset="0" stop-color="#fff"/><stop offset="0.3" stop-color="#c8c8c8"/>
      <stop offset="0.75" stop-color="#555"/><stop offset="1" stop-color="#1e1e1e"/>
    </radialGradient>
    <linearGradient id="sh" x1="0" x2="1"><stop offset="0" stop-color="#000" stop-opacity=".55"/><stop offset="1" stop-color="#000" stop-opacity=".1"/></linearGradient>
  </defs>
  <ellipse cx="3.42" cy="1.80" rx="0.52" ry="0.1" fill="url(#sh)"/>
  <circle cx="3.33" cy="1.10" r="0.58" fill="url(#g)"/>
</svg>`;

async function raster(svg: string) {
  const { data, info } = await sharp(Buffer.from(svg), { density: 72 }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data: data as Buffer, w: info.width as number, h: info.height as number };
}

async function main() {
  const [txt, pic] = [await raster(textSvg), await raster(picSvg)];
  const layers: Record<string, { data: Buffer; w: number; h: number }> = { line: txt, 'image:default': pic };
  const src: RasterSource = {
    widthIn: PAPER_W, lengthIn: PAPER_H, contentTop: 0.2, contentBottom: 1.98, contentLeft: 0.4, contentRight: 3.95,
    layers: ['line', 'image:default'],
    render(x0, y0, w, h, dpi, layer = 'line'): Raster {
      const L = layers[layer];
      const W = Math.max(1, Math.ceil(w * dpi)), H = Math.max(1, Math.ceil(h * dpi));
      const rgba = new Uint8ClampedArray(W * H * 4);
      const k = SRC_DPI / dpi;
      for (let j = 0; j < H; j++) {
        const sy = Math.floor((y0 * dpi + j + 0.5) * k);
        for (let i = 0; i < W; i++) {
          const sx = Math.floor((x0 * dpi + i + 0.5) * k);
          const o = (j * W + i) * 4;
          if (sx < 0 || sy < 0 || sx >= L.w || sy >= L.h) { if (layer === 'line') rgba.fill(255, o, o + 4); continue; }
          const q = (sy * L.w + sx) * 4;
          rgba[o] = L.data[q]; rgba[o + 1] = L.data[q + 1]; rgba[o + 2] = L.data[q + 2]; rgba[o + 3] = L.data[q + 3];
        }
      }
      return { w: W, h: H, rgba };
    },
  };

  // --- print it on the default printer (Apple ImageWriter II preset)
  const s = defaultSettings('9pin');
  const g = HEADS[s.printer.model];
  const r = ((s.head.pinDiameterMm * MM) / 2) * (0.9 + 0.22 * Math.min(s.pins.force, 1.6));
  const dotGain = (Math.PI * r * r) / (g.pitchIn / s.printer.hDpi);
  const o: DriverOptions = {
    hDpi: s.printer.hDpi, pins: g.pinsUsed, pitchIn: g.pitchIn, feedUnitIn: g.feedUnitIn, threshold: s.printer.threshold,
    split: 1000 / (s.printer.hDpi * s.carriage.speed) < s.pins.recoveryMs,
    image: { dither: 'floyd', serpentine: true, lpi: 18, angleDeg: 45, brightness: 0, contrast: 1, gamma: 1, linearize: true, dotGain, seed: s.seed },
  };
  const store = new ImpactStore();
  const sim = new PrinterSim(s, drive(src, o), store);
  sim.advanceTo(1e9);
  console.log(`${PRINTERS[s.printer.preset as keyof typeof PRINTERS]?.name ?? 'printer'}: ${store.count} impacts`);

  // --- rasterise the impacts: per-pixel covered area C and optical depth D (as the shader does)
  const C = new Float32Array(OUT_W * OUT_H), D = new Float32Array(OUT_W * OUT_H);
  const K = s.paper.inkDensity;
  for (let n = 0; n < store.count; n++) {
    const b = n * IMPACT_FLOATS, d = store.data;
    const cx = d[b] * S, cy = d[b + 1] * S, rp = d[b + 2] * S, mass = d[b + 3];
    const w = 0.7, x0 = Math.max(0, Math.floor(cx - rp - 2)), x1 = Math.min(OUT_W - 1, Math.ceil(cx + rp + 2));
    const y0 = Math.max(0, Math.floor(cy - rp - 2)), y1 = Math.min(OUT_H - 1, Math.ceil(cy + rp + 2));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const dist = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      const cov = Math.min(1, Math.max(0, (rp - dist) / (2 * w) + 0.5));
      if (cov <= 0) continue;
      const i = y * OUT_W + x;
      C[i] += cov; D[i] += cov * K * mass;
    }
  }

  // --- paper, sprocket strip and ink, mixed in linear light
  const lin = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const enc = (v: number) => Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055));
  const paper = [0.972, 0.966, 0.943].map(lin), ink = [0.1, 0.1, 0.13].map(lin), desk = [0.48, 0.466, 0.43].map(lin);
  const hash = (x: number, y: number) => { let h = (x * 374761393 + y * 668265263) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };
  const out = Buffer.alloc(OUT_W * OUT_H * 3);
  for (let y = 0; y < OUT_H; y++) for (let x = 0; x < OUT_W; x++) {
    const i = y * OUT_W + x, px = x / S, py = y / S;
    // tractor holes down the left edge, every 1/2 in
    const hy = (Math.floor(py / 0.5) + 0.5) * 0.5;
    const hole = Math.hypot(px - 0.17, py - hy) < 0.078;
    const perf = Math.abs(px - 0.34) < 0.004 && (py * 20) % 1 < 0.55;
    const tex = 1 - 0.025 * (hash(x >> 1, y >> 1) - 0.5) - 0.02 * (hash(x >> 4, y >> 4) - 0.5);
    const U = Math.min(C[i], 1), dens = U > 0 ? U * (1 - Math.exp(-D[i] / U)) : 0;
    for (let c = 0; c < 3; c++) {
      let v = hole ? desk[c] : paper[c] * tex * (perf ? 0.82 : 1) * (1 - dens * (1 - ink[c]));
      out[i * 3 + c] = enc(Math.min(1, Math.max(0, v)));
    }
  }
  await sharp(out, { raw: { width: OUT_W, height: OUT_H, channels: 3 } }).png({ compressionLevel: 9 }).toFile('social.png');
  console.log('wrote social.png');
}
void main();
