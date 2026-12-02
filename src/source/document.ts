// The source document: a list of draw items positioned in paper inches.
// Nothing is rasterised up front — the driver asks for strips with
// render(), which paints into a reusable hidden canvas at whatever DPI it needs.
//
// Items live on layers. 'line' holds text and line art (thresholded by the
// driver); 'image:<dither>' layers hold pictures (dithered). Each layer is
// rendered separately so the driver can treat them differently, the way an
// object-aware printer driver would.

import { Settings, PaperGeometry, paperGeometry } from '../config';
import { DITHERS } from '../driver/dither';
import { Bitmap, ImageSet } from './images';

export interface Raster {
  w: number;
  h: number;
  cov?: Float32Array; // 0 = paper, 1 = full ink, row-major
  alpha?: Float32Array; // image layers: how much of each pixel the picture covers
  rgba?: Uint8ClampedArray; // raw pixels instead of cov/alpha (faster: the driver reads them directly)
}

/** What the driver needs from anything printable. */
export interface RasterSource {
  widthIn: number;
  lengthIn: number;
  contentTop: number;
  contentBottom: number;
  /** optional horizontal extent of everything printable, so strips can skip the margins */
  contentLeft?: number;
  contentRight?: number;
  layers?: string[];
  touches?(layer: string, y0: number, y1: number): boolean;
  render(x0: number, y0: number, wIn: number, hIn: number, dpi: number, layer?: string, raw?: boolean): Raster;
}

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

interface Base {
  layer: string;
  top: number;
  bottom: number;
}

interface TextItem extends Base {
  kind: 'text';
  text: string;
  x: number;
  y: number; // baseline
  sizeIn: number;
  font: string;
}

interface ShapeItem extends Base {
  kind: 'shape';
  draw: (ctx: Ctx2D) => void; // drawn in inch units
}

interface ImageItem extends Base {
  kind: 'image';
  bitmap: Bitmap;
  x: number;
  w: number;
}

type Item = TextItem | ShapeItem | ImageItem;

export const FONTS = ['Courier Prime', 'IBM Plex Mono', 'IBM Plex Sans', 'IBM Plex Serif'];

function fontCss(family: string): string {
  const generic = /Sans/.test(family) ? 'sans-serif' : /Serif/.test(family) ? 'serif' : '"Courier New", monospace';
  return `"${family}", ${generic}`;
}

function makeCanvas(w: number, h: number): { canvas: HTMLCanvasElement | OffscreenCanvas; ctx: Ctx2D } {
  const canvas: HTMLCanvasElement | OffscreenCanvas = typeof OffscreenCanvas !== 'undefined'
    ? new OffscreenCanvas(w, h)
    : Object.assign(document.createElement('canvas'), { width: w, height: h });
  const ctx = canvas.getContext('2d', { willReadFrequently: true }) as Ctx2D | null;
  if (!ctx) throw new Error('2D canvas unavailable');
  return { canvas, ctx };
}

export async function loadFont(family: string): Promise<void> {
  if (typeof document === 'undefined' || !document.fonts) return;
  const timeout = new Promise<void>(r => setTimeout(r, 2500));
  try {
    await Promise.race([document.fonts.load(`20px ${fontCss(family)}`).then(() => undefined), timeout]);
  } catch { /* fall back silently */ }
}

export class SourceDocument implements RasterSource {
  readonly paper: PaperGeometry;
  readonly items: Item[] = [];
  widthIn: number;
  lengthIn: number;
  contentTop = Infinity;
  contentLeft = 0;
  contentRight = 0;
  contentBottom = -Infinity;
  overflow = false;
  missingImage = false;
  layers: string[] = [];
  private canvas: HTMLCanvasElement | OffscreenCanvas;
  private ctx: Ctx2D;
  /** pictures rasterised once per layer and DPI; each band copies its rows from here */
  private layerCache = new Map<string, { x0: number; y0: number; w: number; h: number; data: Uint8ClampedArray } | null>();
  private ascentK = 0.8;
  private descentK = 0.22;

  constructor(s: Settings, private images: ImageSet = {}) {
    this.paper = paperGeometry(s.paper.type);
    this.widthIn = this.paper.widthIn;
    const { canvas, ctx } = makeCanvas(1024, 128);
    this.canvas = canvas;
    this.ctx = ctx;
    this.layout(s);
    this.paper.sheets = Math.max(1, Math.ceil((this.contentBottom + 1e-6) / this.paper.sheetIn));
    if (!this.paper.tractor) this.paper.sheets = 1;
    this.lengthIn = this.paper.sheets * this.paper.sheetIn;
    if (!isFinite(this.contentTop)) { this.contentTop = 0; this.contentBottom = 0; }
    const set = new Set(this.items.map(i => i.layer));
    this.layers = [...set].sort((a, b) => (a === 'line' ? -1 : b === 'line' ? 1 : a.localeCompare(b)));
  }

  static async create(s: Settings, images: ImageSet = {}): Promise<SourceDocument> {
    await loadFont(s.doc.font);
    return new SourceDocument(s, images);
  }

  private add(item: Item): void {
    this.items.push(item);
    this.contentTop = Math.min(this.contentTop, item.top);
    this.contentBottom = Math.max(this.contentBottom, item.bottom);
  }

  private text(text: string, x: number, base: number, sizeIn: number, font: string): void {
    this.add({ kind: 'text', layer: 'line', text, x, y: base, sizeIn, font, top: base - this.ascentK * sizeIn, bottom: base + this.descentK * sizeIn });
  }

  private image(bitmap: Bitmap, x: number, y: number, w: number, dither: string): number {
    const h = (w * bitmap.height) / bitmap.width;
    this.add({ kind: 'image', layer: `image:${dither}`, bitmap, x, w, top: y, bottom: y + h });
    return h;
  }

  private layout(s: Settings): void {
    const p = this.paper;
    const d = s.doc;
    const m = d.marginIn;
    const left = p.stripIn + m;
    const right = p.widthIn - p.stripIn - m;
    // text, pictures and patterns all stay inside this box (long words may overrun a little)
    this.contentLeft = Math.max(0, left - 0.1);
    this.contentRight = Math.min(p.widthIn, right + 0.6);
    const boxW = right - left;
    const sizeIn = d.sizePt / 72;
    const lineH = sizeIn * d.lineHeight;
    const font = fontCss(d.font);
    const ctx = this.ctx;
    ctx.font = `100px ${font}`;
    const measure = (t: string) => (ctx.measureText(t).width / 100) * sizeIn;
    const mt = ctx.measureText('Hg');
    this.ascentK = (mt.fontBoundingBoxAscent || 80) / 100;
    this.descentK = (mt.fontBoundingBoxDescent || 22) / 100;
    const ascent = this.ascentK * sizeIn;
    const descent = this.descentK * sizeIn;

    let sheet = 0;
    let y = m;
    y += this.addPattern(s, left, y, boxW, font);

    if (s.image.source !== 'none' && d.pattern !== 'sampler') {
      const bm = this.images[s.image.source];
      if (bm) {
        y += this.image(bm, left, y, boxW, 'default') + 0.3;
      } else this.missingImage = true;
    }

    const sheetBottom = () => sheet * p.sheetIn + p.sheetIn - m;
    const newLine = (): boolean => {
      if (y + lineH > sheetBottom() + 1e-9) {
        if (!p.tractor) { this.overflow = true; return false; }
        sheet++;
        y = Math.max(y, sheet * p.sheetIn + m);
      }
      return true;
    };
    const emit = (text: string) => {
      const base = y + (lineH - (ascent + descent)) / 2 + ascent;
      if (text.trim()) this.text(text, left, base, sizeIn, font);
      y += lineH;
    };

    if (!d.text.trim()) return;
    const paras = d.text.replace(/\r/g, '').replace(/\t/g, '    ').split('\n');
    outer: for (const para of paras) {
      if (!para.length) {
        if (!newLine()) break;
        emit('');
        continue;
      }
      const tokens = para.split(/( +)/).filter(t => t.length);
      let line = '';
      for (const tok of tokens) {
        const trial = line + tok;
        if (line.trim() && !/^ +$/.test(tok) && measure(trial) > boxW) {
          if (!newLine()) break outer;
          emit(line.replace(/ +$/, ''));
          line = tok;
        } else {
          line = trial;
        }
      }
      if (!newLine()) break;
      emit(line);
    }
  }

  /** Optional test pattern above the text. Returns the height it used. */
  private addPattern(s: Settings, left: number, top: number, w: number, font: string): number {
    const pattern = s.doc.pattern;
    if (pattern === 'none') return 0;
    const lw = 0.012;
    if (pattern === 'sampler') {
      // the same picture through every dither, 3 across
      const bm = this.images[s.image.source === 'none' ? 'landscape' : s.image.source] ?? this.images.landscape;
      if (!bm) { this.missingImage = true; return 0; }
      const cols = 3;
      const gap = 0.3;
      const cw = (w - gap * (cols - 1)) / cols;
      const ch = (cw * bm.height) / bm.width;
      const label = 9 / 72;
      let y = top;
      DITHERS.forEach(([kind, name], i) => {
        const c = i % cols;
        if (c === 0 && i > 0) y += ch + label * 2.6;
        const x = left + c * (cw + gap);
        this.image(bm, x, y, cw, kind);
        this.text(name.toUpperCase(), x, y + ch + label * 1.5, label, font);
      });
      return y + ch + label * 2.6 - top + 0.1;
    }
    if (pattern === 'alignment') {
      const h = 2.0;
      this.add({
        kind: 'shape', layer: 'line', top, bottom: top + h,
        draw: ctx => {
          ctx.fillStyle = '#000';
          ctx.strokeStyle = '#000';
          ctx.lineWidth = lw;
          // vertical rules: bidirectional misregistration shows as zig-zags
          for (let x = 0; x <= w + 1e-6; x += 0.25) ctx.fillRect(left + x - lw / 2, top, lw, 1.1);
          // fine pitch ladder
          for (let x = 0; x < w * 0.5; x += 0.05) ctx.fillRect(left + x, top + 1.25, lw, 0.3);
          // diagonals and a circle: wobble and feed error show up here
          ctx.beginPath();
          ctx.moveTo(left + w * 0.55, top + 1.25);
          ctx.lineTo(left + w * 0.75, top + 1.95);
          ctx.moveTo(left + w * 0.75, top + 1.25);
          ctx.lineTo(left + w * 0.55, top + 1.95);
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(left + w * 0.88, top + 1.6, 0.34, 0, Math.PI * 2);
          ctx.stroke();
          ctx.fillRect(left, top + 1.95, w, lw);
        },
      });
      return h + 0.25;
    }
    // solid: ribbon depletion, pin wear and feed banding are easiest to see in fills
    const h = 1.8;
    this.add({
      kind: 'shape', layer: 'line', top, bottom: top + h,
      draw: ctx => {
        ctx.fillStyle = '#000';
        ctx.fillRect(left, top, w, 1.1);
        let x = left;
        for (let i = 0; x < left + w; i++) {
          const bw = 0.02 + (i % 6) * 0.03;
          ctx.fillRect(x, top + 1.3, bw, 0.5);
          x += bw * 2;
        }
      },
    });
    return h + 0.25;
  }

  /** Draw items (optionally one layer) whose bounds meet the region, with (x0, y0) at the canvas origin. */
  private drawItems(ctx: Ctx2D, x0: number, y0: number, wIn: number, hIn: number, dpi: number, layer?: string): void {
    ctx.fillStyle = '#000';
    ctx.textBaseline = 'alphabetic';
    ctx.imageSmoothingEnabled = true;
    if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
    for (const it of this.items) {
      if ((layer && it.layer !== layer) || it.bottom < y0 || it.top > y0 + hIn) continue;
      if (it.kind === 'text') {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.font = `${it.sizeIn * dpi}px ${it.font}`;
        ctx.fillText(it.text, (it.x - x0) * dpi, (it.y - y0) * dpi);
      } else if (it.kind === 'shape') {
        ctx.setTransform(dpi, 0, 0, dpi, -x0 * dpi, -y0 * dpi);
        it.draw(ctx);
      } else {
        if (it.x > x0 + wIn || it.x + it.w < x0) continue;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.drawImage(it.bitmap, (it.x - x0) * dpi, (it.top - y0) * dpi, it.w * dpi, (it.bottom - it.top) * dpi);
      }
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  /**
   * Show the source as the driver sees it, in full colour: every layer drawn
   * onto a visible canvas at the given view (paper drawn by the caller).
   */
  paint(ctx: CanvasRenderingContext2D, x0: number, y0: number, wPx: number, hPx: number, dpi: number): void {
    this.drawItems(ctx, x0, y0, wPx / dpi, hPx / dpi, dpi);
  }

  private cachedLayer(layer: string, dpi: number) {
    const key = `${layer}@${dpi}`;
    if (this.layerCache.has(key)) return this.layerCache.get(key)!;
    const its = this.items.filter(i => i.layer === layer && i.kind === 'image') as ImageItem[];
    let entry: { x0: number; y0: number; w: number; h: number; data: Uint8ClampedArray } | null = null;
    if (its.length) {
      const x0 = Math.min(...its.map(i => i.x));
      const x1 = Math.max(...its.map(i => i.x + i.w));
      const y0 = Math.min(...its.map(i => i.top));
      const y1 = Math.max(...its.map(i => i.bottom));
      const w = Math.ceil((x1 - x0) * dpi) + 2;
      const h = Math.ceil((y1 - y0) * dpi) + 2;
      if (w * h <= 24e6) {
        const { ctx } = makeCanvas(w, h);
        ctx.clearRect(0, 0, w, h);
        this.drawItems(ctx, x0, y0, x1 - x0, y1 - y0, dpi, layer);
        entry = { x0, y0, w, h, data: ctx.getImageData(0, 0, w, h).data };
      }
    }
    this.layerCache.set(key, entry);
    return entry;
  }

  touches(layer: string, y0: number, y1: number): boolean {
    return this.items.some(it => it.layer === layer && it.bottom >= y0 && it.top <= y1);
  }

  render(x0: number, y0: number, wIn: number, hIn: number, dpi: number, layer = 'line', raw = false): Raster {
    const w = Math.max(1, Math.ceil(wIn * dpi));
    const h = Math.max(1, Math.ceil(hIn * dpi));
    if (this.canvas.width < w || this.canvas.height < h) {
      this.canvas.width = Math.max(this.canvas.width, w);
      this.canvas.height = Math.max(this.canvas.height, h);
    }
    const isImage = layer !== 'line';
    if (isImage && raw) {
      const c = this.cachedLayer(layer, dpi);
      if (c) {
        // copy the strip out of the cached raster (transparent outside the picture)
        const out = new Uint8ClampedArray(w * h * 4);
        const ox = Math.round((x0 - c.x0) * dpi);
        const oy = Math.round((y0 - c.y0) * dpi);
        const xa = Math.max(0, -ox);
        const xb = Math.min(w, c.w - ox);
        if (xb > xa) {
          for (let yy = 0; yy < h; yy++) {
            const cy = oy + yy;
            if (cy < 0 || cy >= c.h) continue;
            const src = (cy * c.w + ox + xa) * 4;
            out.set(c.data.subarray(src, src + (xb - xa) * 4), (yy * w + xa) * 4);
          }
        }
        return { w, h, rgba: out };
      }
    }
    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (isImage) ctx.clearRect(0, 0, w, h);
    else {
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, w, h);
    }
    this.drawItems(ctx, x0, y0, wIn, hIn, dpi, layer);
    const img = ctx.getImageData(0, 0, w, h).data;
    if (raw) return { w, h, rgba: img };
    const cov = new Float32Array(w * h);
    const alpha = isImage ? new Float32Array(w * h) : undefined;
    for (let i = 0, j = 0; i < cov.length; i++, j += 4) {
      cov[i] = 1 - (0.2126 * img[j] + 0.7152 * img[j + 1] + 0.0722 * img[j + 2]) / 255;
      if (alpha) alpha[i] = img[j + 3] / 255;
    }
    return { w, h, cov, alpha };
  }
}
