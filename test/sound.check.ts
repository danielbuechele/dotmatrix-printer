// Offline render of the printer sound through a fake AudioContext: checks level and buzz pitch.
// Run: npx tsx test/sound.check.ts
import { defaultSettings, HEADS } from '../src/config';
import { drive } from '../src/driver/driver';
import { PrinterSim } from '../src/printer/printer';
import { ImpactStore } from '../src/printer/impacts';
import { PrinterSound, makeKernels } from '../src/audio/sound';
import { RasterSource, Raster } from '../src/source/document';

// solid band: every pin fires on every column -> a column-rate buzz
const src: RasterSource = { widthIn: 8.5, lengthIn: 11, contentTop: 1, contentBottom: 1.6,
  render(x0, y0, w, h, dpi): Raster { const W = Math.ceil(w * dpi), H = Math.ceil(h * dpi); const cov = new Float32Array(W * H);
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) { const x = x0 + (i + .5) / dpi, y = y0 + (j + .5) / dpi; cov[j * W + i] = (y > 1 && y < 1.6 && x > 1 && x < 7.5) ? 1 : 0; }
    return { w: W, h: H, cov }; } };

function render(speed: number): Float32Array {
  const fs = 48000;
  const s = defaultSettings('9pin');
  const g = HEADS['9pin'];
  const sim = new PrinterSim(s, drive(src, { hDpi: 120, pins: g.pinsUsed, pitchIn: g.pitchIn, feedUnitIn: g.feedUnitIn, threshold: .35, split: false }), new ImpactStore());
  sim.audioLog = [];
  const snd = new PrinterSound({ volume: 1, pins: 1, motor: 0.6, feed: 0.6 });
  const chunks: Float32Array[] = [];
  const S = snd as unknown as Record<string, unknown>;
  S.ctx = { sampleRate: fs, state: 'running', currentTime: 0,
    createBuffer: (_c: number, n: number) => { const d = new Float32Array(n); chunks.push(d); return { copyToChannel: (a: Float32Array) => d.set(a) }; },
    createBufferSource: () => ({ connect() {}, start() {} }) };
  S.master = {}; S.fs = fs; S.enabled = true; S.kernels = makeKernels(fs); S.tail = new Float32Array(Math.round(0.012 * fs));
  const frame = 1 / 60;
  while (!sim.done) {
    const h0 = sim.head(); const t0 = sim.time;
    sim.advanceTo(sim.time + frame * speed);
    const h1 = sim.head();
    snd.push({ t0, t1: sim.time, events: sim.audioLog!, carriageIn: Math.abs(h1.x - h0.x), feedIn: Math.max(0, h1.y - h0.y), wall: (sim.time - t0) / speed, speed });
    sim.audioLog!.length = 0;
  }
  const n = chunks.reduce((a, c) => a + c.length, 0);
  const out = new Float32Array(n); let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

// dominant periodicity via autocorrelation of the rectified signal over a printing stretch
function buzzHz(x: Float32Array, fs: number): number {
  let best = 0, bestLag = 0;
  const seg = x.subarray(Math.floor(x.length * 0.25), Math.floor(x.length * 0.25) + 8192);
  const env = Float32Array.from(seg, v => Math.abs(v));
  const mean = env.reduce((a, b) => a + b, 0) / env.length;
  for (let lag = Math.floor(fs / 6000); lag < Math.floor(fs / 40); lag++) {
    let acc = 0; for (let i = 0; i + lag < env.length; i++) acc += (env[i] - mean) * (env[i + lag] - mean);
    if (acc > best) { best = acc; bestLag = lag; }
  }
  return fs / bestLag;
}

for (const sp of [0.5, 1, 2]) {
  const x = render(sp);
  let peak = 0, sq = 0; for (const v of x) { peak = Math.max(peak, Math.abs(v)); sq += v * v; }
  const rms = Math.sqrt(sq / x.length);
  console.log(`speed ${sp}x: ${(x.length / 48000).toFixed(2)} s audio, peak ${peak.toFixed(2)}, rms ${rms.toFixed(3)}, buzz ~${buzzHz(x, 48000).toFixed(0)} Hz (column rate x speed = ${(1200 * sp).toFixed(0)} Hz)`);
}
