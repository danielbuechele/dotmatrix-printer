// Built-in images, drawn procedurally at startup (no network needed):
// a dusk landscape with a full tonal range, and a test card with step
// wedges, a ramp, a shaded sphere and a zone plate (great for moiré).

import { Rng } from '../sim/rng';

export type Bitmap = CanvasImageSource & { width: number; height: number };
export type ImageKey = 'landscape' | 'testcard' | 'upload';
export type ImageSet = Partial<Record<ImageKey, Bitmap | null>>;

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

function canvas(w: number, h: number): { c: HTMLCanvasElement | OffscreenCanvas; ctx: Ctx2D } {
  const c: HTMLCanvasElement | OffscreenCanvas = typeof OffscreenCanvas !== 'undefined'
    ? new OffscreenCanvas(w, h)
    : Object.assign(document.createElement('canvas'), { width: w, height: h });
  const ctx = c.getContext('2d') as Ctx2D;
  return { c, ctx };
}

function ridge(rng: Rng, W: number, base: number, amp: number, rough: number): number[] {
  // midpoint displacement
  const n = 257;
  const pts = new Array<number>(n).fill(0);
  pts[0] = rng.next() * amp;
  pts[n - 1] = rng.next() * amp;
  for (let step = n - 1, a = amp; step > 1; step >>= 1, a *= rough) {
    for (let i = step / 2; i < n; i += step) {
      pts[i] = (pts[i - step / 2] + pts[i + step / 2]) / 2 + (rng.next() - 0.5) * a;
    }
  }
  void W;
  return pts.map(v => base - Math.max(0, v));
}

function pine(ctx: Ctx2D, x: number, base: number, h: number): void {
  const tiers = 7;
  for (let i = 0; i < tiers; i++) {
    const t = i / tiers;
    const y0 = base - h * t * 0.92;
    const w = (h * 0.32) * (1 - t * 0.85);
    ctx.beginPath();
    ctx.moveTo(x - w, y0);
    ctx.lineTo(x, y0 - h * 0.28);
    ctx.lineTo(x + w, y0);
    ctx.closePath();
    ctx.fill();
  }
  ctx.fillRect(x - h * 0.02, base - h * 0.1, h * 0.04, h * 0.12);
}

export function makeLandscape(): Bitmap {
  const W = 960;
  const H = 640;
  const { c, ctx } = canvas(W, H);
  const rng = new Rng(77);
  const hz = H * 0.6;

  const sky = ctx.createLinearGradient(0, 0, 0, hz);
  sky.addColorStop(0, '#2c4a7a');
  sky.addColorStop(0.45, '#7d9cc4');
  sky.addColorStop(0.8, '#e9c9a0');
  sky.addColorStop(1, '#fbe8c4');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, W, hz);

  const sx = W * 0.63;
  const sy = hz - 46;
  const glow = ctx.createRadialGradient(sx, sy, 10, sx, sy, 300);
  glow.addColorStop(0, 'rgba(255,236,190,0.95)');
  glow.addColorStop(0.25, 'rgba(255,200,140,0.45)');
  glow.addColorStop(1, 'rgba(255,170,120,0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, hz);
  ctx.fillStyle = '#fff8e2';
  ctx.beginPath();
  ctx.arc(sx, sy, 30, 0, Math.PI * 2);
  ctx.fill();

  // streaky clouds
  for (let i = 0; i < 18; i++) {
    const y = hz * (0.12 + rng.next() * 0.6);
    const a = 0.05 + rng.next() * 0.14;
    ctx.fillStyle = y < hz * 0.4 ? `rgba(235,240,250,${a * 2})` : `rgba(255,236,210,${a * 1.6})`;
    ctx.beginPath();
    ctx.ellipse(rng.next() * W, y, 70 + rng.next() * 200, 5 + rng.next() * 12, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  const layers: [number, number, number, string][] = [
    [hz - 60, 150, 0.55, '#9aa2c0'],
    [hz - 22, 110, 0.5, '#66708f'],
    [hz + 2, 55, 0.6, '#3a405c'],
  ];
  const ridges: number[][] = [];
  for (const [base, amp, rough, col] of layers) {
    const pts = ridge(rng, W, base, amp, rough);
    ridges.push(pts);
    ctx.fillStyle = col;
    ctx.beginPath();
    ctx.moveTo(0, hz + 4);
    pts.forEach((y, i) => ctx.lineTo((i / (pts.length - 1)) * W, y));
    ctx.lineTo(W, hz + 4);
    ctx.closePath();
    ctx.fill();
  }

  // lake with a mirrored, darker ridge
  const water = ctx.createLinearGradient(0, hz, 0, H);
  water.addColorStop(0, '#efd6b4');
  water.addColorStop(0.3, '#8094b8');
  water.addColorStop(1, '#25324f');
  ctx.fillStyle = water;
  ctx.fillRect(0, hz, W, H - hz);
  ctx.fillStyle = 'rgba(40,46,70,0.45)';
  ctx.beginPath();
  ctx.moveTo(0, hz);
  ridges[2].forEach((y, i) => ctx.lineTo((i / (ridges[2].length - 1)) * W, hz + (hz - y) * 0.6));
  ctx.lineTo(W, hz);
  ctx.closePath();
  ctx.fill();
  // sun glitter
  for (let y = hz + 2; y < H; y += 2.5 + (y - hz) * 0.02) {
    const t = (y - hz) / (H - hz);
    const w = 20 + t * 140 * (0.4 + rng.next());
    ctx.fillStyle = `rgba(255,232,185,${0.75 * (1 - t) ** 1.5})`;
    ctx.fillRect(sx - w / 2 + (rng.next() - 0.5) * 30 * t, y, w, 1.2 + t * 1.5);
  }

  // foreground shore and pines
  ctx.fillStyle = '#07080f';
  ctx.beginPath();
  ctx.moveTo(0, H * 0.8);
  for (let x = 0; x <= W * 0.42; x += 12) ctx.lineTo(x, H * 0.8 + (x / (W * 0.42)) ** 2 * H * 0.2 + rng.next() * 6);
  ctx.lineTo(0, H);
  ctx.closePath();
  ctx.fill();
  for (let i = 0; i < 9; i++) {
    const x = 18 + i * 36 + rng.next() * 20;
    pine(ctx, x, H * 0.82 + (x / (W * 0.42)) ** 2 * H * 0.2, 150 + rng.next() * 170 - i * 14);
  }
  ctx.beginPath();
  ctx.moveTo(W, H * 0.9);
  ctx.lineTo(W * 0.86, H);
  ctx.lineTo(W, H);
  ctx.fill();
  pine(ctx, W - 30, H * 0.93, 210);
  pine(ctx, W - 80, H * 0.97, 140);
  return c as Bitmap;
}

export function makeTestCard(): Bitmap {
  const W = 960;
  const H = 720;
  const { c, ctx } = canvas(W, H);
  ctx.fillStyle = '#808080';
  ctx.fillRect(0, 0, W, H);
  // 11-step wedge
  const steps = 11;
  for (let i = 0; i < steps; i++) {
    const v = Math.round((i / (steps - 1)) * 255);
    ctx.fillStyle = `rgb(${v},${v},${v})`;
    ctx.fillRect(20 + (i * (W - 40)) / steps, 20, (W - 40) / steps + 1, 100);
  }
  // continuous ramp
  const ramp = ctx.createLinearGradient(20, 0, W - 20, 0);
  ramp.addColorStop(0, '#000');
  ramp.addColorStop(1, '#fff');
  ctx.fillStyle = ramp;
  ctx.fillRect(20, 132, W - 40, 56);

  // shaded sphere on a dark plate
  ctx.fillStyle = '#161616';
  ctx.fillRect(20, 200, 450, 500);
  const cx = 245;
  const cy = 460;
  const r = 175;
  ctx.fillStyle = 'rgba(0,0,0,0.6)';
  ctx.beginPath();
  ctx.ellipse(cx + 40, cy + r * 0.95, r * 0.95, r * 0.22, 0, 0, Math.PI * 2);
  ctx.fill();
  const g = ctx.createRadialGradient(cx - 60, cy - 70, 8, cx, cy, r);
  g.addColorStop(0, '#ffffff');
  g.addColorStop(0.3, '#c8c8c8');
  g.addColorStop(0.75, '#555');
  g.addColorStop(1, '#1e1e1e');
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();

  // zone plate: spatial frequency rises linearly to the edge
  const zs = 450;
  const zx = W - 20 - zs;
  const zy = 200;
  const img = ctx.createImageData(zs, zs);
  const k = Math.PI / zs;
  for (let y = 0; y < zs; y++) {
    for (let x = 0; x < zs; x++) {
      const dx = x - zs / 2;
      const dy = y - zs / 2;
      const v = 0.5 + 0.5 * Math.cos(k * (dx * dx + dy * dy) * 0.5);
      const o = (y * zs + x) * 4;
      img.data[o] = img.data[o + 1] = img.data[o + 2] = v * 255;
      img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, zx, zy);
  // Siemens star below the zone plate
  const scx = zx + zs / 2;
  const scy = zy + zs + 25;
  ctx.fillStyle = '#000';
  for (let i = 0; i < 36; i += 2) {
    ctx.beginPath();
    ctx.moveTo(scx, scy);
    ctx.arc(scx, scy, 22, (i / 36) * Math.PI * 2, ((i + 1) / 36) * Math.PI * 2);
    ctx.fill();
  }
  return c as Bitmap;
}

let builtins: ImageSet | null = null;
export function builtinImages(): ImageSet {
  if (!builtins) builtins = { landscape: makeLandscape(), testcard: makeTestCard() };
  return builtins;
}
