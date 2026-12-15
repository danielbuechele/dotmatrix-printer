// The printer: firmware + mechanics. Consumes the command stream and turns it
// into a timeline of carriage moves, paper feeds and pin impacts on a
// simulated clock (seconds). Dots land where the physics puts them:
//   impact x = true head position at (fire time + flight time) + pin offset
// where the true position includes belt wobble, jitter and backlash, and the
// fire time is what the firmware *thinks* is right (its own flight/stagger
// compensation, which may be off).

import { Settings, HEADS, MM, HeadGeometry } from '../config';
import { Command } from '../driver/driver';
import { Move } from './motion';
import { Ribbon, RIBBON_HEIGHT_IN } from './ribbon';
import { ImpactStore } from './impacts';
import { Rng, noise1 } from '../sim/rng';

interface Ev {
  t: number; // impact time
  x: number;
  y: number;
  pin: number;
  energy: number;
  vx: number;
}

interface Segment {
  kind: 'travel' | 'print';
  t0: number;
  t1: number;
  move: Move;
  y0: number;
  y1: number;
  feedT1: number;
  events: Ev[];
  ei: number;
  ribbon0: number;
  plane: number;
}

export interface HeadState {
  x: number; // head reference (pin column A) on paper, inches
  y: number; // top pin on paper, inches
  printing: boolean;
  dir: number;
}

const HOME_X = -0.4;
const FEED_STEP_S = 0.0004;
const FEED_SETTLE_S = 0.008;
// 4-colour ribbon: time for the ribbon to shift to another stripe
const RIBBON_SHIFT_S = 0.12;

export class PrinterSim {
  time = 0;
  done = false;
  readonly ribbon: Ribbon;
  /** one ink map per ribbon stripe (C, M, Y, K); K is `ribbon`. Only K is used with a black ribbon. */
  readonly ribbons: Ribbon[];
  readonly geo: HeadGeometry;
  readonly lastImpact: Float64Array;
  readonly stagger: Float32Array;
  readonly wear: Float32Array;
  stats = { passes: 0, impacts: 0, dropped: 0, broken: 0, feeds: 0 };
  /** when set, every impact is appended as [t, energy, pin] for the sound engine */
  audioLog: number[] | null = null;
  hDpi = 120;
  pinsAddr = 8;
  pitch = 1 / 72;
  feedUnit = 1 / 216;

  private headX = HOME_X;
  private paperY = 0;
  private visY = 0;
  private pendingFeed = 0;
  private ribbonAdv = 0;
  private tPlan = 0;
  private ended = false;
  private queue: Segment[] = [];
  private cur: Segment | null = null;
  private lastFire: Float64Array;
  private fwStagger: Float32Array;
  private pinYErr: Float32Array;
  private rng: Rng;
  private noiseSeed: number;
  /** ribbon stripe under the head: 0 C, 1 M, 2 Y, 3 K */
  plane = 3;

  constructor(private s: Settings, private job: Iterator<Command>, private store: ImpactStore) {
    this.geo = HEADS[s.printer.model];
    const n = this.geo.pins;
    this.pitch = this.geo.pitchIn;
    this.pinsAddr = this.geo.pinsUsed;
    this.feedUnit = this.geo.feedUnitIn;
    this.rng = new Rng(s.seed);
    const pinRng = this.rng.fork(1);
    this.noiseSeed = (s.seed * 7919) | 0;
    this.ribbon = new Ribbon(s.ribbon);
    this.ribbons = [new Ribbon(s.ribbon), new Ribbon(s.ribbon), new Ribbon(s.ribbon), this.ribbon];
    this.lastImpact = new Float64Array(n).fill(-1);
    this.lastFire = new Float64Array(n).fill(-1);
    this.stagger = new Float32Array(n);
    this.fwStagger = new Float32Array(n);
    this.wear = new Float32Array(n);
    this.pinYErr = new Float32Array(n);
    for (let p = 0; p < n; p++) {
      const off = this.geo.staggered && p % 2 ? s.head.staggerMm * MM : 0;
      this.stagger[p] = off;
      this.fwStagger[p] = this.geo.staggered && p % 2 ? off + s.head.fwStaggerErrorMm * MM : 0;
      const w = pinRng.next();
      this.wear[p] = Math.min(0.95, s.pins.wear * w * w * 1.6);
      this.pinYErr[p] = pinRng.normal() * s.pins.yJitterMm * MM * 0.6;
    }
  }

  get pinDiameterIn(): number {
    return this.s.head.pinDiameterMm * MM;
  }

  /** Ribbon position (u) currently under the head. */
  get ribbonU(): number {
    const c = this.cur;
    if (c && c.kind === 'print') return c.ribbon0 + this.s.ribbon.advance * Math.abs(this.head().x - c.move.x0) + this.head().x;
    return this.ribbonAdv + this.headX;
  }

  get endTime(): number {
    return this.tPlan;
  }

  /** Advance the clock to T, emitting impacts. Stops early (returns false) past the deadline. */
  advanceTo(T: number, deadline = Infinity): boolean {
    let n = 0;
    for (;;) {
      if (!this.cur) {
        this.cur = this.nextSegment();
        if (!this.cur) {
          this.done = true;
          break;
        }
        if (this.cur.kind === 'print') this.stats.passes++;
      }
      const seg = this.cur;
      const ev = seg.events;
      while (seg.ei < ev.length && ev[seg.ei].t <= T) {
        this.emit(seg, ev[seg.ei++]);
        if ((++n & 255) === 0 && performance.now() > deadline) {
          this.time = ev[seg.ei - 1].t;
          return false;
        }
      }
      if (seg.t1 <= T) {
        this.visY = seg.y1;
        this.cur = null;
        if (performance.now() > deadline) {
          this.time = seg.t1;
          return false;
        }
        continue;
      }
      break;
    }
    this.time = this.done ? Math.min(T, this.tPlan) : T;
    return true;
  }

  /** Time of the next thing that happens (for single-stepping). */
  nextEventTime(): number {
    const c = this.cur;
    if (c && c.ei < c.events.length) return c.events[c.ei].t + 1e-5;
    if (c) return c.t1;
    return this.time + 1e-4;
  }

  head(t = this.time): HeadState {
    const c = this.cur;
    if (!c) return { x: this.done ? HOME_X : this.headX, y: this.visY, printing: false, dir: 1 };
    let y = c.y1;
    if (c.feedT1 > c.t0) y = c.y0 + (c.y1 - c.y0) * Math.min(1, Math.max(0, (t - c.t0) / (c.feedT1 - c.t0)));
    const x = c.kind === 'print' ? this.trueX(c.move, t) : c.move.pos(t);
    return { x, y, printing: c.kind === 'print', dir: c.move.dir };
  }

  private trueX(m: Move, t: number): number {
    const c = this.s.carriage;
    let x = m.pos(t) - m.dir * (c.backlashMm * MM) / 2;
    const tau = t - m.cruiseT;
    const w = 2 * Math.PI * c.wobbleHz;
    const z = Math.min(0.99, c.wobbleDamping);
    if (tau >= 0) x -= m.dir * c.wobbleMm * MM * Math.exp(-z * w * tau) * Math.cos(w * Math.sqrt(1 - z * z) * tau);
    else if (t > m.t0) x -= m.dir * c.wobbleMm * MM;
    x += c.jitterMm * MM * noise1(t * c.jitterHz, this.noiseSeed);
    return x;
  }

  private nextSegment(): Segment | null {
    if (this.queue.length) return this.queue.shift()!;
    for (;;) {
      const r = this.job.next();
      if (r.done) return this.planEnd();
      const c = r.value;
      switch (c.op) {
        case 'mode':
          this.hDpi = c.hDpi;
          this.pinsAddr = Math.min(c.pins, this.geo.pins);
          this.pitch = c.pitchIn;
          this.feedUnit = c.feedUnitIn;
          break;
        case 'ribbon':
          // the head waits while the ribbon shifts to the other stripe
          if (c.plane !== this.plane && this.tPlan > 0) this.tPlan += RIBBON_SHIFT_S;
          this.plane = c.plane;
          break;
        case 'feed':
          this.pendingFeed += c.steps;
          break;
        case 'band':
          this.planBand(c.startCol, c.cols);
          return this.queue.shift() ?? null;
        case 'end':
          return this.planEnd();
      }
    }
  }

  private planTravel(toX: number): void {
    const s = this.s;
    let feedDur = 0;
    const y0 = this.paperY;
    if (this.pendingFeed !== 0) {
      // negative steps feed the paper back (multi-pass colour printing rewinds to the top)
      const steps = this.pendingFeed;
      const n = Math.abs(steps);
      this.pendingFeed = 0;
      let d = steps * this.feedUnit * (1 + s.feed.scaleErrorPct / 100);
      d += s.feed.stepNoiseMm * MM * Math.sqrt(n) * this.rng.normal();
      if (this.rng.next() < s.feed.slipChance) d -= Math.sign(steps) * s.feed.slipMm * MM;
      this.paperY += d;
      this.stats.feeds++;
      feedDur = n * FEED_STEP_S + FEED_SETTLE_S;
    }
    const move = new Move(this.tPlan, this.headX, toX, s.carriage.slewSpeed, s.carriage.accel * 1.5);
    const dur = Math.max(move.duration, feedDur);
    if (dur <= 0) return;
    this.ribbonAdv += s.ribbon.advance * Math.abs(toX - this.headX);
    this.queue.push({
      kind: 'travel', t0: this.tPlan, t1: this.tPlan + dur, move, y0, y1: this.paperY,
      feedT1: this.tPlan + feedDur, events: [], ei: 0, ribbon0: 0, plane: this.plane,
    });
    this.tPlan += dur;
    this.headX = toX;
  }

  private planBand(startCol: number, cols: Uint32Array): void {
    const s = this.s;
    const v = s.carriage.speed;
    const a = s.carriage.accel;
    const fwFlight = s.pins.fwFlightMs / 1000;
    const flight = s.pins.flightMs / 1000;
    const xFirst = (startCol + 0.5) / this.hDpi;
    const xLast = (startCol + cols.length - 0.5) / this.hDpi;
    let maxSt = 0;
    for (let p = 0; p < this.geo.pins; p++) maxSt = Math.max(maxSt, Math.abs(this.fwStagger[p]));
    const ramp = (v * v) / (2 * a) + maxSt + v * Math.max(flight, fwFlight) + 0.05;
    let dir = 1;
    if (s.printer.bidirectional) {
      const dL = Math.abs(this.headX - (xFirst - ramp));
      const dR = Math.abs(this.headX - (xLast + ramp));
      dir = dR < dL ? -1 : 1;
    }
    const xa = dir > 0 ? xFirst - ramp : xLast + ramp;
    const xb = dir > 0 ? xLast + ramp : xFirst - ramp;
    this.planTravel(xa);

    const move = new Move(this.tPlan, xa, xb, v, a);
    const tc0 = move.cruiseT;
    const xc0 = move.cruiseX;
    const P = s.pins;
    const rec = P.recoveryMs / 1000;
    const tj = P.timingJitterUs * 1e-6;
    const yj = P.yJitterMm * MM;
    const events: Ev[] = [];
    const n = cols.length;
    for (let k = 0; k < n; k++) {
      const j = dir > 0 ? k : n - 1 - k;
      const mask = cols[j];
      if (!mask) continue;
      const colX = (startCol + j + 0.5) / this.hDpi;
      for (let p = 0; p < this.pinsAddr; p++) {
        if (!((mask >>> p) & 1)) continue;
        const target = colX - this.fwStagger[p] - dir * v * fwFlight;
        const tf = tc0 + ((target - xc0) * dir) / v + tj * this.rng.normal();
        const since = tf - this.lastFire[p];
        let rf = 1;
        if (this.lastFire[p] >= 0 && since < rec) {
          if (P.recoveryMode === 'drop') {
            this.stats.dropped++;
            continue;
          }
          rf = Math.max(0, since / rec) ** 2;
        }
        this.lastFire[p] = tf;
        if (P.brokenPin === p + 1) {
          this.stats.broken++;
          continue;
        }
        const energy = P.force * (1 - this.wear[p]) * (1 + P.energyJitter * this.rng.normal()) * rf;
        if (energy < 0.03) continue;
        const ti = tf + flight * (1 + 0.03 * this.rng.normal());
        events.push({
          t: ti,
          x: this.trueX(move, ti) + this.stagger[p],
          y: this.paperY + p * this.pitch + this.pinYErr[p] + yj * this.rng.normal(),
          pin: p,
          energy,
          vx: move.vel(ti),
        });
      }
    }
    events.sort((e1, e2) => e1.t - e2.t);
    this.queue.push({
      kind: 'print', t0: this.tPlan, t1: move.t1, move, y0: this.paperY, y1: this.paperY,
      feedT1: this.tPlan, events, ei: 0, ribbon0: this.ribbonAdv, plane: this.plane,
    });
    this.ribbonAdv += s.ribbon.advance * Math.abs(xb - xa);
    this.tPlan = move.t1;
    this.headX = xb;
  }

  private planEnd(): Segment | null {
    if (this.ended) return this.queue.shift() ?? null;
    this.ended = true;
    this.planTravel(HOME_X);
    return this.queue.shift() ?? null;
  }

  private emit(seg: Segment, ev: Ev): void {
    const s = this.s;
    const u = seg.ribbon0 + s.ribbon.advance * Math.abs(ev.x - seg.move.x0) + ev.x;
    const span = (this.geo.pins - 1) * this.pitch;
    const vR = RIBBON_HEIGHT_IN / 2 - span / 2 + ev.pin * this.pitch;
    const ink = (this.ribbons[seg.plane] ?? this.ribbon).strike(u, vR, ev.t, ev.energy);
    const mass = ev.energy * ink * s.ribbon.transfer;
    // printed dot = pin tip footprint, grown by fabric compression with harder strikes
    const r = ((s.head.pinDiameterMm * MM) / 2) * (0.9 + 0.22 * Math.min(ev.energy, 1.6));
    const dwell = s.pins.dwellMs / 1000;
    this.store.push(ev.x, ev.y, r, mass, ev.vx * dwell, 0, u % 16, vR, seg.plane, Math.min(1, this.wear[ev.pin] * 2), ev.pin, ev.energy);
    this.lastImpact[ev.pin] = ev.t;
    if (this.audioLog) this.audioLog.push(ev.t, ev.energy, ev.pin);
    this.stats.impacts++;
  }
}
