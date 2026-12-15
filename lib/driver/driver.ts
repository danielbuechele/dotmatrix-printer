// The driver: turns a RasterSource into the command stream a real printer
// would receive (ESC/P-like). It samples the source on the printer's own dot
// grid, slices the page into head-height bands and, when asked, splits bands
// so no pin has to fire on consecutive columns.
//
// Line art (text, rules) is thresholded. Pictures go through a tone pipeline
// (contrast, gamma, sRGB → reflectance, dot-gain compensation) and are then
// dithered with error carried continuously from band to band.
//
// With a colour (CMYK) ribbon, pictures are separated per dot cell into cyan,
// magenta, yellow and black, each plane dithered on its own; text stays on K.
// Each band is then printed in up to four passes, light inks first
// (Y, M, C, K), with a `ribbon` command whenever the ribbon has to shift.
// Or, with passes: 'page', the whole page is printed in yellow, then the
// paper is fed back to the top for magenta, and so on.

import type { RasterSource } from '../source';
import { Ditherer, DitherKind } from './dither';

// planes: 0 C, 1 M, 2 Y, 3 K
export const PLANE_C = 0;
export const PLANE_M = 1;
export const PLANE_Y = 2;
export const PLANE_K = 3;
/** pass order within a band on a colour ribbon: light to dark, so dark ink doesn't soil the light stripes */
export const PRINT_ORDER = [PLANE_Y, PLANE_M, PLANE_C, PLANE_K];
/** classic screen angles per plane (C, M, Y, K), used by the halftone dither */
const SCREEN_ANGLES = [15, 75, 0, 45];

export type Command =
  | { op: 'mode'; hDpi: number; pins: number; pitchIn: number; feedUnitIn: number }
  | { op: 'ribbon'; plane: number }
  | { op: 'feed'; steps: number }
  | { op: 'band'; plane: number; startCol: number; cols: Uint32Array; band: number; sub: number }
  | { op: 'end' };

export interface ImageOptions {
  dither: DitherKind;
  serpentine: boolean;
  lpi: number;
  angleDeg: number;
  brightness: number;
  contrast: number;
  gamma: number;
  linearize: boolean;
  /** dot area ÷ cell area; 0 disables dot-gain compensation */
  dotGain: number;
  seed: number;
}

export interface DriverOptions {
  hDpi: number;
  pins: number; // pins addressed per band
  pitchIn: number;
  feedUnitIn: number;
  threshold: number;
  split: boolean; // split bands so no pin fires on consecutive columns
  sourceDpi?: number;
  image?: ImageOptions;
  /** set to print pictures in colour on a CMYK ribbon */
  color?: ColorOptions;
}

export interface ColorOptions {
  /** share of the grey common to C, M and Y that is printed in K instead (0 = CMY only, 1 = full GCR) */
  blackGen: number;
  /** 'band' (default): all colours line by line. 'page': the whole page per colour, rewinding the paper in between */
  passes?: 'band' | 'page';
}

export function bandHeightIn(o: DriverOptions): number {
  return o.pins * o.pitchIn;
}

function sourceDpi(o: DriverOptions): number {
  // 2× the finer of the two dot pitches is enough for area-averaging; more only costs time
  return o.sourceDpi ?? Math.min(720, Math.max(288, Math.ceil(Math.max(o.hDpi, 1 / o.pitchIn) * 2)));
}

/**
 * Area-average one layer of one band onto the dot grid.
 * Returns mean coverage per cell, and for image layers the mean picture
 * luminance inside the picture plus how much of the cell the picture covers.
 */
export function sampleCells(src: RasterSource, o: DriverOptions, topIn: number, layer = 'line'): { cov: Float32Array; frac?: Float32Array } {
  const dpi = sourceDpi(o);
  const nCols = Math.ceil(src.widthIn * o.hDpi);
  // only rasterise across the printable part of the line, starting on a column boundary
  const c0 = Math.max(0, Math.floor((src.contentLeft ?? 0) * o.hDpi));
  const c1 = Math.min(nCols, Math.ceil((src.contentRight ?? src.widthIn) * o.hDpi));
  // a dot's cell spans ±half a pitch around the pin centre
  const y0 = topIn - o.pitchIn / 2;
  const r = src.render(c0 / o.hDpi, y0, (c1 - c0) / o.hDpi, o.pins * o.pitchIn, dpi, layer, true);
  const n = o.pins * nCols;
  const sum = new Float32Array(n);
  const wsum = new Float32Array(n);
  const cnt = new Float32Array(n);
  const rowToPin = o.pitchIn * dpi;
  const colScale = o.hDpi / dpi;
  const image = layer !== 'line';
  // precompute which column each pixel falls in (same for every row)
  const colOf = new Int32Array(r.w);
  for (let xx = 0; xx < r.w; xx++) colOf[xx] = Math.min(c1, c0 + Math.floor((xx + 0.5) * colScale));
  const px = r.rgba;
  for (let yy = 0; yy < r.h; yy++) {
    const p = Math.floor(yy / rowToPin);
    if (p >= o.pins) break;
    const rowOff = yy * r.w;
    const binOff = p * nCols;
    for (let xx = 0; xx < r.w; xx++) {
      const c = colOf[xx];
      if (c >= c1) break;
      const i = binOff + c;
      let cv: number;
      let al = 1;
      if (px) {
        const j = (rowOff + xx) * 4;
        cv = 1 - (0.2126 * px[j] + 0.7152 * px[j + 1] + 0.0722 * px[j + 2]) / 255;
        if (image) al = px[j + 3] / 255;
      } else {
        cv = r.cov![rowOff + xx];
        if (image && r.alpha) al = r.alpha[rowOff + xx];
      }
      if (image) {
        sum[i] += cv * al;
        wsum[i] += al;
      } else sum[i] += cv;
      cnt[i] += 1;
    }
  }
  if (!image || (!px && !r.alpha)) {
    for (let i = 0; i < n; i++) sum[i] = cnt[i] > 0 ? sum[i] / cnt[i] : 0;
    return image ? { cov: sum, frac: cnt.map(v => (v > 0 ? 1 : 0)) } : { cov: sum };
  }
  for (let i = 0; i < n; i++) {
    sum[i] = wsum[i] > 0 ? sum[i] / wsum[i] : 0;
    wsum[i] = cnt[i] > 0 ? wsum[i] / cnt[i] : 0;
  }
  return { cov: sum, frac: wsum };
}

/** Area-average a picture layer onto the dot grid keeping R, G and B (sRGB, 0..1), plus picture coverage. */
export function sampleCellsRGB(src: RasterSource, o: DriverOptions, topIn: number, layer: string): { r: Float32Array; g: Float32Array; b: Float32Array; frac: Float32Array } {
  const dpi = sourceDpi(o);
  const nCols = Math.ceil(src.widthIn * o.hDpi);
  const c0 = Math.max(0, Math.floor((src.contentLeft ?? 0) * o.hDpi));
  const c1 = Math.min(nCols, Math.ceil((src.contentRight ?? src.widthIn) * o.hDpi));
  const y0 = topIn - o.pitchIn / 2;
  const ras = src.render(c0 / o.hDpi, y0, (c1 - c0) / o.hDpi, o.pins * o.pitchIn, dpi, layer, true);
  const n = o.pins * nCols;
  const r = new Float32Array(n);
  const g = new Float32Array(n);
  const b = new Float32Array(n);
  const wsum = new Float32Array(n);
  const cnt = new Float32Array(n);
  const rowToPin = o.pitchIn * dpi;
  const colScale = o.hDpi / dpi;
  const colOf = new Int32Array(ras.w);
  for (let xx = 0; xx < ras.w; xx++) colOf[xx] = Math.min(c1, c0 + Math.floor((xx + 0.5) * colScale));
  const px = ras.rgba;
  for (let yy = 0; yy < ras.h; yy++) {
    const p = Math.floor(yy / rowToPin);
    if (p >= o.pins) break;
    const rowOff = yy * ras.w;
    const binOff = p * nCols;
    for (let xx = 0; xx < ras.w; xx++) {
      const c = colOf[xx];
      if (c >= c1) break;
      const i = binOff + c;
      let R: number, G: number, B: number, a: number;
      if (px) {
        const j = (rowOff + xx) * 4;
        R = px[j] / 255; G = px[j + 1] / 255; B = px[j + 2] / 255; a = px[j + 3] / 255;
      } else {
        // grey-only rasters: coverage is ink, so luminance = 1 − coverage
        R = G = B = 1 - ras.cov![rowOff + xx];
        a = ras.alpha ? ras.alpha[rowOff + xx] : 1;
      }
      r[i] += R * a; g[i] += G * a; b[i] += B * a;
      wsum[i] += a;
      cnt[i] += 1;
    }
  }
  for (let i = 0; i < n; i++) {
    const w = wsum[i];
    if (w > 0) { r[i] /= w; g[i] /= w; b[i] /= w; }
    wsum[i] = cnt[i] > 0 ? w / cnt[i] : 0;
  }
  return { r, g, b, frac: wsum };
}

const srgbToLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);

/** Picture luminance → fraction of cells that should get a dot. */
export function toneCurve(o: ImageOptions): (lum: number) => number {
  const g = 1 / Math.max(0.05, o.gamma);
  const c = o.dotGain;
  const max = c > 0 ? 1 - Math.exp(-c) : 1;
  return (lum: number) => {
    let L = (lum - 0.5) * o.contrast + 0.5 + o.brightness;
    L = Math.min(1, Math.max(0, L)) ** g;
    const R = o.linearize ? srgbToLinear(L) : L;
    const area = 1 - R; // ink coverage we want on paper
    // overlapping round dots: coverage(f) ≈ (1 − e^(−c·f)) / (1 − e^(−c)); invert it
    return c > 0 ? Math.min(1, -Math.log(1 - area * max) / c) : area;
  };
}

/**
 * Picture colour → ink fraction per plane (C, M, Y, K), after brightness,
 * contrast and gamma, sRGB → reflectance, black generation and dot-gain
 * compensation. Inks multiply, so with black k: (1 − c) = (1 − c′)(1 − k).
 */
export function separation(o: ImageOptions, c: ColorOptions): (r: number, g: number, b: number, out: Float32Array) => void {
  const g = 1 / Math.max(0.05, o.gamma);
  const dg = o.dotGain;
  const max = dg > 0 ? 1 - Math.exp(-dg) : 1;
  const adjust = (v: number) => {
    let L = (v - 0.5) * o.contrast + 0.5 + o.brightness;
    L = Math.min(1, Math.max(0, L)) ** g;
    return o.linearize ? srgbToLinear(L) : L;
  };
  const gain = (a: number) => (dg > 0 ? Math.min(1, -Math.log(1 - Math.min(1, Math.max(0, a)) * max) / dg) : a);
  return (r, gr, b, out) => {
    const cy = 1 - adjust(r);
    const ma = 1 - adjust(gr);
    const ye = 1 - adjust(b);
    const k = c.blackGen * Math.min(cy, ma, ye);
    const rest = k < 0.999 ? 1 / (1 - k) : 0;
    out[PLANE_C] = gain((cy - k) * rest);
    out[PLANE_M] = gain((ma - k) * rest);
    out[PLANE_Y] = gain((ye - k) * rest);
    out[PLANE_K] = gain(k);
  };
}

function trim(cols: Uint32Array): { start: number; cols: Uint32Array } | null {
  let a = 0;
  let b = cols.length - 1;
  while (a <= b && !cols[a]) a++;
  while (b >= a && !cols[b]) b--;
  if (a > b) return null;
  return { start: a, cols: cols.slice(a, b + 1) };
}

/** Split so a pin never fires in two consecutive columns of the same pass. */
function splitAdjacent(cols: Uint32Array): Uint32Array[] {
  const even = new Uint32Array(cols.length);
  const odd = new Uint32Array(cols.length);
  for (let i = 0; i < cols.length; i++) (i % 2 ? odd : even)[i] = cols[i];
  return [even, odd];
}

/** Rasterise and dither one band into full-width pin masks, per ink plane. */
export class BandRasterizer {
  private ditherers = new Map<string, Ditherer>();
  private tone: ((l: number) => number) | null;
  private sep: ReturnType<typeof separation> | null;
  readonly nCols: number;

  constructor(private src: RasterSource, private o: DriverOptions) {
    this.nCols = Math.ceil(src.widthIn * o.hDpi);
    this.tone = o.image ? toneCurve(o.image) : null;
    this.sep = o.image && o.color ? separation(o.image, o.color) : null;
  }

  private ditherer(layer: string, plane = PLANE_K): Ditherer {
    const key = plane === PLANE_K ? layer : `${layer}#${plane}`;
    let d = this.ditherers.get(key);
    if (!d) {
      const im = this.o.image!;
      const k = layer.split(':')[1];
      const kind = (k && k !== 'default' ? k : im.dither) as DitherKind;
      // colour planes get their own screen angle and seed; K keeps the configured ones
      const angleDeg = this.sep && kind === 'halftone' ? SCREEN_ANGLES[plane] : im.angleDeg;
      const seed = plane === PLANE_K ? im.seed : im.seed + (plane + 1) * 101;
      d = new Ditherer({ kind, serpentine: im.serpentine, lpi: im.lpi, angleDeg, hDpi: this.o.hDpi, pitchIn: this.o.pitchIn, seed }, this.nCols);
      this.ditherers.set(key, d);
    }
    return d;
  }

  /** Pin masks for the black plane only (pictures in grey). */
  band(topIn: number, bandIndex: number): Uint32Array {
    return this.planes(topIn, bandIndex)[PLANE_K];
  }

  /** Pin masks per plane: [C, M, Y, K]. Without a colour ribbon only K is used. */
  planes(topIn: number, bandIndex: number): Uint32Array[] {
    const { src, o } = this;
    const n = this.nCols;
    const out = [0, 1, 2, 3].map(() => new Uint32Array(n));
    const cols = out[PLANE_K];
    const y0 = topIn - o.pitchIn / 2;
    const y1 = y0 + o.pins * o.pitchIn;
    for (const layer of src.layers ?? ['line']) {
      const isImage = layer.startsWith('image');
      if (src.touches && !src.touches(layer, y0, y1)) {
        if (isImage) for (const p of [PLANE_C, PLANE_M, PLANE_Y, PLANE_K]) this.ditherers.get(p === PLANE_K ? layer : `${layer}#${p}`)?.reset();
        continue;
      }
      if (isImage && this.sep) {
        const s = sampleCellsRGB(src, o, topIn, layer);
        const tones = [0, 1, 2, 3].map(() => new Float32Array(o.pins * n));
        const ink = new Float32Array(4);
        for (let i = 0; i < tones[0].length; i++) {
          const f = s.frac[i];
          if (f <= 0) continue;
          this.sep(s.r[i], s.g[i], s.b[i], ink);
          for (let p = 0; p < 4; p++) tones[p][i] = f * ink[p];
        }
        for (let p = 0; p < 4; p++) {
          // offset each plane's rows so ordered dithers don't stack every ink on the same dots
          const row0 = bandIndex * o.pins + (p === PLANE_K ? 0 : (p + 1) * 3);
          const bits = this.ditherer(layer, p).band(tones[p], o.pins, row0, topIn);
          const dst = out[p];
          for (let c = 0; c < n; c++) dst[c] |= bits[c];
        }
        continue;
      }
      const s = sampleCells(src, o, topIn, layer);
      if (!isImage || !this.tone || !s.frac) {
        for (let p = 0; p < o.pins; p++) {
          for (let c = 0; c < n; c++) if (s.cov[p * n + c] >= o.threshold) cols[c] |= 1 << p;
        }
        continue;
      }
      const tone = new Float32Array(o.pins * n);
      for (let i = 0; i < tone.length; i++) {
        const f = s.frac[i];
        if (f > 0) tone[i] = f * this.tone(1 - s.cov[i]);
      }
      const bits = this.ditherer(layer).band(tone, o.pins, bandIndex * o.pins, topIn);
      for (let c = 0; c < n; c++) cols[c] |= bits[c];
    }
    return out;
  }
}

export function* drive(src: RasterSource, o: DriverOptions): Generator<Command> {
  yield { op: 'mode', hDpi: o.hDpi, pins: o.pins, pitchIn: o.pitchIn, feedUnitIn: o.feedUnitIn };
  let plane = PLANE_K;
  yield { op: 'ribbon', plane };
  const bandUnits = Math.round(bandHeightIn(o) / o.feedUnitIn);
  const raster = new BandRasterizer(src, o);
  const order = o.color ? PRINT_ORDER : [PLANE_K];
  // the head starts at top of form (y = 0); bands sit on whole feed units
  let posUnits = 0;

  interface Band { unit: number; band: number; trimmed: ({ start: number; cols: Uint32Array } | null)[] }
  /** every band with something to print, top to bottom (rasterised as it's reached) */
  function* bands(): Generator<Band> {
    let unit = Math.max(0, Math.floor((src.contentTop - o.pitchIn) / o.feedUnitIn));
    const endUnits = Math.ceil(src.contentBottom / o.feedUnitIn);
    for (let band = 0; unit <= endUnits; unit += bandUnits, band++) {
      const trimmed = raster.planes(unit * o.feedUnitIn, band).map(m => trim(m));
      if (order.some(p => trimmed[p])) yield { unit, band, trimmed };
    }
  }
  /** one plane of one band: feed to it (backwards too), shift the ribbon if needed, print */
  function* print(b: Band, p: number): Generator<Command> {
    const t = b.trimmed[p];
    if (!t) return;
    if (b.unit !== posUnits) {
      yield { op: 'feed', steps: b.unit - posUnits };
      posUnits = b.unit;
    }
    if (p !== plane) {
      plane = p;
      yield { op: 'ribbon', plane };
    }
    const passes = o.split ? splitAdjacent(t.cols) : [t.cols];
    let sub = 0;
    for (const pass of passes) {
      const tp = trim(pass);
      if (!tp) continue;
      yield { op: 'band', plane, startCol: t.start + tp.start, cols: tp.cols, band: b.band, sub: sub++ };
    }
  }

  if (o.color?.passes === 'page') {
    // one colour at a time over the whole page, light to dark, rewinding the paper in between
    const seen: Band[] = [];
    for (let i = 0; i < order.length; i++) {
      for (const b of i === 0 ? bands() : seen) {
        if (i === 0) seen.push(b);
        yield* print(b, order[i]);
      }
    }
  } else {
    for (const b of bands()) for (const p of order) yield* print(b, p);
  }
  yield { op: 'end' };
}
