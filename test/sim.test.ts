// Headless checks for driver + printer (no DOM needed). Run: npx tsx test/sim.test.ts
import { defaultSettings, HEADS, Settings, drive, DriverOptions, toneCurve, PrinterSim, ImpactStore, IMPACT_FLOATS, RasterSource, Raster, Ditherer, DITHERS, blueNoise, BLUE_N } from '../lib';

// A fake page: vertical bars every 0.5in plus a solid block, analytic coverage.
const src: RasterSource = {
  widthIn: 8.5, lengthIn: 11, contentTop: 1, contentBottom: 3,
  render(x0, y0, w, h, dpi): Raster {
    const W = Math.ceil(w * dpi), H = Math.ceil(h * dpi);
    const cov = new Float32Array(W * H);
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
      const x = x0 + (i + 0.5) / dpi, y = y0 + (j + 0.5) / dpi;
      const inY = y >= 1 && y <= 3;
      const bar = inY && x > 1 && x < 7.5 && (x % 0.5) < 0.02;
      const block = y >= 2.2 && y <= 2.8 && x > 1 && x < 3;
      cov[j * W + i] = bar || block ? 1 : 0;
    }
    return { w: W, h: H, cov };
  },
};

function opts(s: Settings, split: boolean): DriverOptions {
  const g = HEADS[s.printer.model];
  return { hDpi: s.printer.hDpi, pins: g.pinsUsed, pitchIn: g.pitchIn, feedUnitIn: g.feedUnitIn, threshold: s.printer.threshold, split };
}

function run(s: Settings, split: boolean, stepsPerSec?: number) {
  const store = new ImpactStore();
  const sim = new PrinterSim(s, drive(src, opts(s, split)), store);
  if (stepsPerSec) {
    // emulate frame-by-frame playback
    let t = 0;
    while (!sim.done) { t += 1 / stepsPerSec; sim.advanceTo(t); }
  } else sim.advanceTo(Infinity);
  return { sim, store };
}

let fail = 0;
const check = (name: string, ok: boolean, info = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} ${info}`); if (!ok) fail++; };

for (const model of ['9pin', '24pin'] as const) {
  const s = defaultSettings(model);
  const a = run(s, false);
  const b = run(s, false, 60);
  check(`${model}: impacts produced`, a.store.count > 1000, `n=${a.store.count} passes=${a.sim.stats.passes} t=${a.sim.time.toFixed(2)}s`);
  const same = a.store.count === b.store.count && a.store.data.subarray(0, a.store.count * IMPACT_FLOATS).every((v, i) => v === b.store.data[i]);
  check(`${model}: deterministic across playback rates`, same);
  // dots land inside the page content bounds
  let minY = 1e9, maxY = -1e9, minX = 1e9, maxX = -1e9;
  for (let i = 0; i < a.store.count; i++) {
    const x = a.store.data[i * IMPACT_FLOATS], y = a.store.data[i * IMPACT_FLOATS + 1];
    minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  check(`${model}: placement`, minX > 0.95 && maxX < 7.55 && minY > 0.95 && maxY < 3.1, `x ${minX.toFixed(3)}..${maxX.toFixed(3)} y ${minY.toFixed(3)}..${maxY.toFixed(3)}`);

  // high density without split must drop dots; with split it must not
  const hd = defaultSettings(model);
  hd.printer.hDpi = HEADS[model].dpiChoices[2];
  const noSplit = run(hd, false);
  const withSplit = run(hd, true);
  check(`${model}: recovery drops without split`, noSplit.sim.stats.dropped > 0, `dropped=${noSplit.sim.stats.dropped}`);
  check(`${model}: no drops with split`, withSplit.sim.stats.dropped === 0, `passes=${withSplit.sim.stats.passes}`);

  // bidirectional misregistration grows with uncompensated flight time
  const bars = (s2: Settings) => {
    const r = run(s2, false);
    // mean x of dots near the bar at x=4.0 per pass direction (by y band parity is unreliable; use smear sign)
    let sp = 0, np = 0, sn = 0, nn = 0;
    for (let i = 0; i < r.store.count; i++) {
      const x = r.store.data[i * IMPACT_FLOATS], y = r.store.data[i * IMPACT_FLOATS + 1], sx = r.store.data[i * IMPACT_FLOATS + 4];
      if (Math.abs(x - 4.01) < 0.05 && y < 2.1) { if (sx > 0) { sp += x; np++; } else { sn += x; nn++; } }
    }
    return Math.abs(sp / np - sn / nn) * 25.4;
  };
  const comp = defaultSettings(model); comp.carriage.backlashMm = 0; comp.pins.fwFlightMs = comp.pins.flightMs;
  const unc = defaultSettings(model); unc.carriage.backlashMm = 0; unc.pins.fwFlightMs = 0;
  const mc = bars(comp), mu = bars(unc);
  check(`${model}: bidi offset emerges from flight time`, mu > 0.08 && mc < 0.03, `compensated=${mc.toFixed(3)}mm uncompensated=${mu.toFixed(3)}mm`);
}

// ---- dithering: tone fidelity on flat patches, cross-band continuity
{
  const nCols = 240, pins = 8, bands = 30;
  for (const [kind] of DITHERS) {
    if (kind === 'threshold') continue;
    for (const level of [0.1, 0.25, 0.5, 0.8]) {
      // Atkinson drops 1/4 of the error, so light tones vanish by design
      if (kind === 'atkinson' && level < 0.2) continue;
      const d = new Ditherer({ kind, serpentine: true, lpi: 18, angleDeg: 45, hDpi: 120, pitchIn: 1 / 72, seed: 3 }, nCols);
      let on = 0;
      const tone = new Float32Array(pins * nCols).fill(level);
      for (let b = 0; b < bands; b++) {
        const cols = d.band(tone, pins, b * pins, b * pins / 72);
        for (const m of cols) for (let p = 0; p < pins; p++) on += (m >>> p) & 1;
      }
      const frac = on / (nCols * pins * bands);
      const tol = kind === 'atkinson' ? 0.08 : kind === 'bayer2' ? 0.13 : kind === 'halftone' ? 0.06 : 0.03;
      if (Math.abs(frac - level) > tol) check(`dither ${kind} @${level}`, false, `got ${frac.toFixed(3)}`);
    }
  }
  check('dithers reproduce flat tones', fail === 0);
  const bn = blueNoise();
  const ranks = new Set(Array.from(bn, v => Math.round(v * BLUE_N * BLUE_N - 0.5)));
  check('blue noise matrix is a full permutation', ranks.size === BLUE_N * BLUE_N);
  const tc = toneCurve({ dither: 'floyd', serpentine: true, lpi: 18, angleDeg: 45, brightness: 0, contrast: 1, gamma: 1, linearize: true, dotGain: 1.5, seed: 1 });
  check('tone curve endpoints', Math.abs(tc(1)) < 1e-6 && Math.abs(tc(0) - 1) < 1e-6, `white=${tc(1)} black=${tc(0)}`);
  check('dot gain lightens midtones', tc(0.5) < 1 - 0.214, `mid=${tc(0.5).toFixed(3)}`);
}

// ---- CMYK ribbon: colour separation, pass order, planes on impacts
{
  // a red patch and a mid-grey patch on an image layer, a text bar on the line layer
  const colorSrc: RasterSource = {
    widthIn: 8.5, lengthIn: 11, contentTop: 1, contentBottom: 2, layers: ['line', 'image:default'],
    render(x0, y0, w, h, dpi, layer = 'line'): Raster {
      const W = Math.ceil(w * dpi), H = Math.ceil(h * dpi);
      const rgba = new Uint8ClampedArray(W * H * 4);
      for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
        const x = x0 + (i + 0.5) / dpi, y = y0 + (j + 0.5) / dpi;
        const k = (j * W + i) * 4;
        if (layer === 'line') {
          const bar = y >= 1.7 && y <= 1.8 && x > 1 && x < 7;
          rgba.fill(bar ? 0 : 255, k, k + 3); rgba[k + 3] = 255;
        } else if (y >= 1 && y <= 1.5) {
          if (x > 1 && x < 3) { rgba[k] = 255; rgba[k + 1] = 0; rgba[k + 2] = 0; rgba[k + 3] = 255; }
          else if (x > 4 && x < 6) { rgba.fill(110, k, k + 3); rgba[k + 3] = 255; }
        }
      }
      return { w: W, h: H, rgba };
    },
  };
  const s = defaultSettings('24pin');
  s.ribbon.type = 'cmyk';
  const o = (blackGen: number): DriverOptions => ({ ...opts(s, false), image: { dither: 'floyd', serpentine: true, lpi: 18, angleDeg: 45, brightness: 0, contrast: 1, gamma: 1, linearize: true, dotGain: 0, seed: 1 }, color: { blackGen } });
  const cmds = [...drive(colorSrc, o(0.5))];
  const ribbons = cmds.filter(c => c.op === 'ribbon').map(c => (c as { plane: number }).plane);
  check('cmyk: ribbon shifts between stripes', new Set(ribbons).size === 4, `shifts=${ribbons.length}`);
  // within each band, passes go Y → M → C → K
  let ordered = true;
  const rank = [2, 1, 0, 3];
  let lastBand = -1, lastRank = -1;
  for (const c of cmds) if (c.op === 'band') {
    if (c.band !== lastBand) { lastBand = c.band; lastRank = -1; }
    if (rank[c.plane] < lastRank) ordered = false;
    lastRank = rank[c.plane];
  }
  check('cmyk: passes print light inks first', ordered);

  // where each plane's dots land
  const count = (blackGen: number) => {
    const store = new ImpactStore();
    const sim = new PrinterSim(s, drive(colorSrc, o(blackGen)), store);
    sim.advanceTo(Infinity);
    const n = { red: [0, 0, 0, 0], grey: [0, 0, 0, 0], text: [0, 0, 0, 0] };
    for (let i = 0; i < store.count; i++) {
      const d = store.data.subarray(i * IMPACT_FLOATS, (i + 1) * IMPACT_FLOATS);
      const [x, y, plane] = [d[0], d[1], d[8]];
      const zone = y > 1.65 ? n.text : x < 3.2 ? n.red : x > 3.8 ? n.grey : null;
      if (zone) zone[plane]++;
    }
    return { n, store };
  };
  const g0 = count(0), g1 = count(1);
  const red = g0.n.red;
  check('cmyk: red prints magenta + yellow, little cyan', red[1] > 1000 && red[2] > 1000 && red[0] < red[1] * 0.1, `C=${red[0]} M=${red[1]} Y=${red[2]} K=${red[3]}`);
  check('cmyk: text stays on the black stripe', g0.n.text[3] > 500 && g0.n.text[0] + g0.n.text[1] + g0.n.text[2] === 0, `K=${g0.n.text[3]}`);
  const grey0 = g0.n.grey, grey1 = g1.n.grey;
  check('cmyk: grey is CMY without black generation', grey0[3] === 0 && grey0[0] > 1000, `C=${grey0[0]} K=${grey0[3]}`);
  check('cmyk: full black generation moves grey to K', grey1[3] > 1000 && grey1[0] + grey1[1] + grey1[2] < grey1[3] * 0.05, `C+M+Y=${grey1[0] + grey1[1] + grey1[2]} K=${grey1[3]}`);
  // whole page per colour: Y, M, C, K one after another, rewinding the paper in between
  const pageCmds = [...drive(colorSrc, { ...o(0.5), color: { blackGen: 0.5, passes: 'page' } })];
  const pageRibbons = pageCmds.filter(c => c.op === 'ribbon').map(c => (c as { plane: number }).plane);
  check('cmyk page: one ribbon shift per colour', pageRibbons.join() === '3,2,1,0,3', pageRibbons.join());
  const backFeeds = pageCmds.filter(c => c.op === 'feed' && c.steps < 0).length;
  check('cmyk page: paper rewinds between colours', backFeeds === 3, `reverse feeds=${backFeeds}`);
  const planeSeq = pageCmds.filter(c => c.op === 'band').map(c => (c as { plane: number }).plane);
  const layered = planeSeq.every((p, i) => i === 0 || rank[p] >= rank[planeSeq[i - 1]]);
  check('cmyk page: each layer finishes before the next', layered);
  const perPlane = (cmdsIn: typeof pageCmds) => {
    const store = new ImpactStore();
    const sim = new PrinterSim(s, cmdsIn[Symbol.iterator](), store);
    sim.advanceTo(Infinity);
    const n = [0, 0, 0, 0];
    for (let i = 0; i < store.count; i++) n[store.data[i * IMPACT_FLOATS + 8]]++;
    return n;
  };
  const nb = perPlane(cmds), np = perPlane(pageCmds);
  check('cmyk page: same dots per colour as line by line', nb.every((v, i) => Math.abs(v - np[i]) <= v * 0.01), `band=${nb.join('/')} page=${np.join('/')}`);
  const again = count(0.5).store, first = count(0.5).store;
  check('cmyk: deterministic', again.count === first.count && again.data.subarray(0, again.count * IMPACT_FLOATS).every((v, i) => v === first.data[i]), `n=${first.count}`);
}

(globalThis as { process?: { exit(c: number): void } }).process?.exit(fail ? 1 : 0);
