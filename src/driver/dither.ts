// Dithering on the printer's own dot grid. Cells are not square (a 9-pin
// head at 120 dpi is 120 × 72), and that anisotropy is part of the look.
//
// Error diffusion runs row by row across the whole page: each band carries
// its leftover error into the next band, exactly as if the page were one
// continuous raster.

import { Rng } from '../sim/rng';

export type DitherKind =
  | 'threshold' | 'random' | 'bayer2' | 'bayer4' | 'bayer8' | 'bluenoise' | 'halftone'
  | 'floyd' | 'atkinson' | 'jarvis' | 'stucki' | 'sierralite';

export const DITHERS: [DitherKind, string][] = [
  ['threshold', 'Threshold'],
  ['random', 'Random noise'],
  ['bayer2', 'Bayer 2×2'],
  ['bayer4', 'Bayer 4×4'],
  ['bayer8', 'Bayer 8×8'],
  ['bluenoise', 'Blue noise'],
  ['halftone', 'Halftone screen'],
  ['floyd', 'Floyd–Steinberg'],
  ['atkinson', 'Atkinson'],
  ['jarvis', 'Jarvis–Judice–Ninke'],
  ['stucki', 'Stucki'],
  ['sierralite', 'Sierra Lite'],
];

export interface DitherOpts {
  kind: DitherKind;
  serpentine: boolean;
  lpi: number; // halftone screen frequency, lines per inch
  angleDeg: number; // halftone screen angle
  hDpi: number;
  pitchIn: number;
  seed: number;
}

// [dx, dy, weight]; weights are divided by the divisor
const KERNELS: Partial<Record<DitherKind, { d: number; k: number[][] }>> = {
  floyd: { d: 16, k: [[1, 0, 7], [-1, 1, 3], [0, 1, 5], [1, 1, 1]] },
  // Atkinson only passes on 6/8 of the error: highlights and shadows clip
  atkinson: { d: 8, k: [[1, 0, 1], [2, 0, 1], [-1, 1, 1], [0, 1, 1], [1, 1, 1], [0, 2, 1]] },
  jarvis: { d: 48, k: [[1, 0, 7], [2, 0, 5], [-2, 1, 3], [-1, 1, 5], [0, 1, 7], [1, 1, 5], [2, 1, 3], [-2, 2, 1], [-1, 2, 3], [0, 2, 5], [1, 2, 3], [2, 2, 1]] },
  stucki: { d: 42, k: [[1, 0, 8], [2, 0, 4], [-2, 1, 2], [-1, 1, 4], [0, 1, 8], [1, 1, 4], [2, 1, 2], [-2, 2, 1], [-1, 2, 2], [0, 2, 4], [1, 2, 2], [2, 2, 1]] },
  sierralite: { d: 4, k: [[1, 0, 2], [-1, 1, 1], [0, 1, 1]] },
};

function bayer(n: number): Float32Array {
  // recursive index matrix, normalised to (rank + 0.5) / n²
  let m = [[0]];
  while (m.length < n) {
    const s = m.length;
    const next: number[][] = [];
    for (let y = 0; y < 2 * s; y++) {
      next.push([]);
      for (let x = 0; x < 2 * s; x++) {
        const q = [0, 2, 3, 1][(y >= s ? 2 : 0) + (x >= s ? 1 : 0)];
        next[y].push(4 * m[y % s][x % s] + q);
      }
    }
    m = next;
  }
  const out = new Float32Array(n * n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) out[y * n + x] = (m[y][x] + 0.5) / (n * n);
  return out;
}

let blueCache: Float32Array | null = null;
export const BLUE_N = 64;

/** Void-and-cluster blue noise threshold matrix (Ulichney 1993), toroidal. */
export function blueNoise(): Float32Array {
  if (blueCache) return blueCache;
  const N = BLUE_N;
  const S = N * N;
  const sigma = 1.5;
  const R = 6;
  const kern: number[] = [];
  for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) kern.push(Math.exp(-(dx * dx + dy * dy) / (2 * sigma * sigma)));
  const energy = new Float32Array(S);
  const bits = new Uint8Array(S);
  const splat = (i: number, sign: number) => {
    const x = i % N;
    const y = (i / N) | 0;
    let k = 0;
    for (let dy = -R; dy <= R; dy++) {
      const yy = ((y + dy) % N + N) % N;
      for (let dx = -R; dx <= R; dx++, k++) energy[yy * N + (((x + dx) % N) + N) % N] += sign * kern[k];
    }
  };
  // pick extreme energy among cells with the given bit value
  const find = (want: number, max: boolean) => {
    let best = -1;
    let bv = max ? -Infinity : Infinity;
    for (let i = 0; i < S; i++) {
      if (bits[i] !== want) continue;
      const e = energy[i];
      if (max ? e > bv : e < bv) { bv = e; best = i; }
    }
    return best;
  };
  const rng = new Rng(4242);
  const initial = Math.floor(S * 0.1);
  for (let n = 0; n < initial;) {
    const i = Math.floor(rng.next() * S);
    if (bits[i]) continue;
    bits[i] = 1;
    splat(i, 1);
    n++;
  }
  // relax: move the tightest cluster into the largest void until stable
  for (let iter = 0; iter < S; iter++) {
    const c = find(1, true);
    bits[c] = 0;
    splat(c, -1);
    const v = find(0, false);
    bits[v] = 1;
    splat(v, 1);
    if (v === c) break;
  }
  const rank = new Int32Array(S);
  const proto = bits.slice();
  const protoE = energy.slice();
  // phase 1: rank the initial points by removing clusters
  let ones = initial;
  while (ones > 0) {
    const c = find(1, true);
    bits[c] = 0;
    splat(c, -1);
    rank[c] = --ones;
  }
  // phase 2 + 3: restore and fill voids
  bits.set(proto);
  energy.set(protoE);
  for (let n = initial; n < S; n++) {
    const v = find(0, false);
    bits[v] = 1;
    splat(v, 1);
    rank[v] = n;
  }
  const out = new Float32Array(S);
  for (let i = 0; i < S; i++) out[i] = (rank[i] + 0.5) / S;
  blueCache = out;
  return out;
}

let spotCdf: Float32Array | null = null;
/** The cosine spot function isn't tone-linear; remap it through its own CDF. */
function spotLut(): Float32Array {
  if (spotCdf) return spotCdf;
  const B = 1024;
  const hist = new Float32Array(B);
  const N = 256;
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const t = 0.5 - 0.25 * (Math.cos((2 * Math.PI * (i + 0.5)) / N) + Math.cos((2 * Math.PI * (j + 0.5)) / N));
    hist[Math.min(B - 1, Math.floor(t * B))]++;
  }
  let acc = 0;
  for (let b = 0; b < B; b++) {
    acc += hist[b];
    hist[b] = (acc - hist[b] / 2) / (N * N);
  }
  spotCdf = hist;
  return hist;
}

function hash2(x: number, y: number, seed: number): number {
  let h = Math.imul(x, 0x27d4eb2d) ^ Math.imul(y, 0x165667b1) ^ Math.imul(seed, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export class Ditherer {
  private err: Float32Array | null = null;
  private matrix: Float32Array | null = null;
  private mN = 0;
  private kernel: { d: number; k: number[][] } | undefined;

  constructor(private o: DitherOpts, private nCols: number) {
    this.kernel = KERNELS[o.kind];
    if (this.kernel) this.err = new Float32Array(3 * (nCols + 4));
    if (o.kind.startsWith('bayer')) {
      this.mN = Number(o.kind.slice(5));
      this.matrix = bayer(this.mN);
    } else if (o.kind === 'bluenoise') {
      this.mN = BLUE_N;
      this.matrix = blueNoise();
    }
  }

  /** Forget carried error (used when a region with no content intervenes). */
  reset(): void {
    this.err?.fill(0);
  }

  /**
   * tone: pins × nCols ink fractions (0 = paper, 1 = solid), row-major by pin.
   * row0: index of the band's first row on the page grid; topIn: its paper y.
   * Returns pin masks per column.
   */
  band(tone: Float32Array, pins: number, row0: number, topIn: number): Uint32Array {
    const n = this.nCols;
    const cols = new Uint32Array(n);
    const o = this.o;
    if (this.kernel && this.err) {
      const W = n + 4; // two cells of padding each side
      const err = this.err;
      const { d, k } = this.kernel;
      for (let p = 0; p < pins; p++) {
        const row = row0 + p;
        const rev = o.serpentine && row % 2 === 1;
        const cur = (row % 3) * W;
        for (let s = 0; s < n; s++) {
          const c = rev ? n - 1 - s : s;
          const v = tone[p * n + c] + err[cur + c + 2];
          const on = v >= 0.5 ? 1 : 0;
          if (on) cols[c] |= 1 << p;
          const e = (v - on) / d;
          for (const [dx, dy, w] of k) {
            const cc = c + (rev ? -dx : dx);
            if (cc < 0 || cc >= n) continue;
            err[((row + dy) % 3) * W + cc + 2] += e * w;
          }
        }
        err.fill(0, cur, cur + W); // this row's slot becomes row + 3
      }
      return cols;
    }
    const m = this.matrix;
    const N = this.mN;
    const ca = Math.cos((o.angleDeg * Math.PI) / 180);
    const sa = Math.sin((o.angleDeg * Math.PI) / 180);
    const f = 2 * Math.PI * o.lpi;
    const lut = o.kind === 'halftone' ? spotLut() : null;
    for (let p = 0; p < pins; p++) {
      const row = row0 + p;
      const y = topIn + p * o.pitchIn;
      for (let c = 0; c < n; c++) {
        const v = tone[p * n + c];
        if (v <= 0) continue;
        let t: number;
        if (m) t = m[(((row % N) + N) % N) * N + (c % N)];
        else if (o.kind === 'halftone') {
          // clustered-dot screen in physical units, independent of the dot grid
          const x = (c + 0.5) / o.hDpi;
          const u = ca * x + sa * y;
          const w = -sa * x + ca * y;
          t = lut![Math.min(1023, Math.floor((0.5 - 0.25 * (Math.cos(f * u) + Math.cos(f * w))) * 1024))];
        } else if (o.kind === 'random') t = hash2(c, row, o.seed);
        else t = 0.5;
        if (v > t) cols[c] |= 1 << p;
      }
    }
    return cols;
  }
}
