// The driver: turns a RasterSource into the command stream a real printer
// would receive (ESC/P-like). It samples the source on the printer's own dot
// grid, slices the page into head-height bands and, when asked, splits bands
// so no pin has to fire on consecutive columns.
//
// Line art (text, rules) is thresholded. Pictures go through a tone pipeline
// (contrast, gamma, sRGB → reflectance, dot-gain compensation) and are then
// dithered with error carried continuously from band to band.

import { RasterSource } from '../source/document';
import { Ditherer, DitherKind } from './dither';

export const PLANE_K = 3; // planes: 0 C, 1 M, 2 Y, 3 K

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

/** Rasterise and dither one band into full-width pin masks. */
export class BandRasterizer {
  private ditherers = new Map<string, Ditherer>();
  private tone: ((l: number) => number) | null;
  readonly nCols: number;

  constructor(private src: RasterSource, private o: DriverOptions) {
    this.nCols = Math.ceil(src.widthIn * o.hDpi);
    this.tone = o.image ? toneCurve(o.image) : null;
  }

  private ditherer(layer: string): Ditherer {
    let d = this.ditherers.get(layer);
    if (!d) {
      const im = this.o.image!;
      const k = layer.split(':')[1];
      const kind = (k && k !== 'default' ? k : im.dither) as DitherKind;
      d = new Ditherer({ kind, serpentine: im.serpentine, lpi: im.lpi, angleDeg: im.angleDeg, hDpi: this.o.hDpi, pitchIn: this.o.pitchIn, seed: im.seed }, this.nCols);
      this.ditherers.set(layer, d);
    }
    return d;
  }

  band(topIn: number, bandIndex: number): Uint32Array {
    const { src, o } = this;
    const n = this.nCols;
    const cols = new Uint32Array(n);
    const y0 = topIn - o.pitchIn / 2;
    const y1 = y0 + o.pins * o.pitchIn;
    for (const layer of src.layers ?? ['line']) {
      const isImage = layer.startsWith('image');
      if (src.touches && !src.touches(layer, y0, y1)) {
        if (isImage) this.ditherers.get(layer)?.reset();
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
    return cols;
  }
}

export function* drive(src: RasterSource, o: DriverOptions): Generator<Command> {
  yield { op: 'mode', hDpi: o.hDpi, pins: o.pins, pitchIn: o.pitchIn, feedUnitIn: o.feedUnitIn };
  yield { op: 'ribbon', plane: PLANE_K };
  const bandUnits = Math.round(bandHeightIn(o) / o.feedUnitIn);
  const raster = new BandRasterizer(src, o);
  // the head starts at top of form (y = 0); bands sit on whole feed units
  let posUnits = 0;
  let unit = Math.max(0, Math.floor((src.contentTop - o.pitchIn) / o.feedUnitIn));
  const endUnits = Math.ceil(src.contentBottom / o.feedUnitIn);
  let band = 0;
  for (; unit <= endUnits; unit += bandUnits, band++) {
    const t = trim(raster.band(unit * o.feedUnitIn, band));
    if (!t) continue;
    if (unit > posUnits) {
      yield { op: 'feed', steps: unit - posUnits };
      posUnits = unit;
    }
    const passes = o.split ? splitAdjacent(t.cols) : [t.cols];
    let sub = 0;
    for (const p of passes) {
      const tp = trim(p);
      if (!tp) continue;
      yield { op: 'band', plane: PLANE_K, startCol: t.start + tp.start, cols: tp.cols, band, sub: sub++ };
    }
  }
  yield { op: 'end' };
}
