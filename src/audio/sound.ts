// Printer sound, synthesised from the simulation itself.
//
// Every frame the app hands over what happened in the slice of simulated time
// it just ran: the pin impacts (time, energy, pin) and how far the carriage and
// paper moved. That slice is rendered into a chunk of audio whose length is the
// wall-clock time it represents at the current playback speed, and chunks are
// queued back to back on the audio clock.
//
//  - impacts: each strike is a short click (damped resonances of the head body,
//    armature and platen plus a contact transient), scaled by impact energy.
//    The column rate turns runs of clicks into the familiar dot-matrix buzz.
//  - carriage: a stepper whine whose pitch is the motor's step rate, i.e. the
//    head's real speed × steps per inch, plus a little belt/bearing rumble.
//  - feed: the paper stepper's buzz while the paper advances.
//
// Event timing is mapped from sim time to wall time, so slowing playback
// spreads the clicks out (and lowers the buzz) while each click keeps its
// physical timbre.

export interface SoundMix {
  volume: number; // master, 0..1
  pins: number; // 0..1
  motor: number; // 0..1
  feed: number; // 0..1
}

export interface SoundSlice {
  t0: number; // sim seconds at the start of the slice
  t1: number;
  events: number[]; // flat [t, energy, pin, ...]
  carriageIn: number; // |carriage travel| during the slice, inches
  feedIn: number; // paper travel during the slice, inches
  wall: number; // wall-clock seconds the slice should last
  speed: number; // playback speed (sim seconds per wall second)
}

const KERNEL_VARIANTS = 6;
const TAIL_S = 0.012;

export function makeKernels(fs: number, pitch = 1): Float32Array[] {
  const len = Math.round(0.009 * fs);
  const out: Float32Array[] = [];
  let seed = 12345;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let v = 0; v < KERNEL_VARIANTS; v++) {
    const k = new Float32Array(len);
    // modes: [freq Hz, decay ms, amplitude]; slightly detuned per pin
    const det = (1 + (rnd() - 0.5) * 0.06) * pitch;
    const modes: [number, number, number][] = [
      [820 * det, 3.2, 0.55], // platen / paper ring
      [2150 * det, 2.0, 1.0], // head body
      [3400 * det, 1.3, 0.7], // armature
      [5200 * det, 0.8, 0.45],
      [7900 * det, 0.45, 0.3], // wire tip
    ];
    const phases = modes.map(() => rnd() * Math.PI * 2);
    for (let n = 0; n < len; n++) {
      const t = n / fs;
      let s = 0;
      for (let m = 0; m < modes.length; m++) {
        const [f, d, a] = modes[m];
        s += a * Math.exp(-t / (d / 1000)) * Math.sin(2 * Math.PI * f * t + phases[m]);
      }
      // contact transient: a burst of noise over the first fraction of a millisecond
      s += (rnd() * 2 - 1) * 1.3 * Math.exp(-t / 0.00018);
      // soft attack so the click doesn't start with a discontinuity
      const attack = Math.min(1, n / (0.00008 * fs));
      k[n] = s * attack;
    }
    out.push(k);
  }
  return out;
}

export class PrinterSound {
  enabled = false;
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private kernels: Float32Array[] = [];
  private fs = 48000;
  private next = 0;
  private tail: Float32Array = new Float32Array(0);
  private motorPhase = 0;
  private feedPhase = 0;
  private lastMotorF = 0;
  private lastFeedF = 0;
  private rumble = 0;
  private noise = 22222;
  // printer character: carriage/feed steps per inch and click pitch (from the printer preset)
  private carriageSteps = 120;
  private feedSteps = 216;
  private clickPitch = 1;

  constructor(public mix: SoundMix) {}

  /** Must be called from a user gesture the first time (browser autoplay rules). */
  async enable(): Promise<boolean> {
    try {
      if (!this.ctx) {
        const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (!AC) return false;
        this.ctx = new AC({ latencyHint: 'interactive' });
        this.fs = this.ctx.sampleRate;
        this.kernels = makeKernels(this.fs, this.clickPitch);
        const comp = this.ctx.createDynamicsCompressor();
        comp.threshold.value = -14;
        comp.knee.value = 10;
        comp.ratio.value = 4;
        comp.attack.value = 0.002;
        comp.release.value = 0.12;
        // a gentle top cut: the printer is heard through its plastic lid
        const lid = this.ctx.createBiquadFilter();
        lid.type = 'lowpass';
        lid.frequency.value = 9000;
        lid.Q.value = 0.5;
        this.master = this.ctx.createGain();
        this.master.gain.value = this.mix.volume;
        this.master.connect(lid);
        lid.connect(comp);
        comp.connect(this.ctx.destination);
        this.tail = new Float32Array(Math.round(TAIL_S * this.fs));
      }
      await this.ctx.resume();
      this.enabled = true;
      this.next = 0;
      return true;
    } catch {
      return false;
    }
  }

  disable(): void {
    this.enabled = false;
    void this.ctx?.suspend();
    this.tail.fill(0);
  }

  /** Switch printer character; rebuilds the click if its pitch changed. */
  setPrinter(p: { carriageSteps: number; feedSteps: number; click: number }): void {
    this.carriageSteps = p.carriageSteps;
    this.feedSteps = p.feedSteps;
    if (p.click !== this.clickPitch) {
      this.clickPitch = p.click;
      if (this.ctx) this.kernels = makeKernels(this.fs, this.clickPitch);
    }
  }

  setMix(mix: SoundMix): void {
    this.mix = mix;
    if (this.master && this.ctx) this.master.gain.setTargetAtTime(mix.volume, this.ctx.currentTime, 0.03);
  }

  /** Forget timing state (after a pause, a reprint or a speed jump). */
  resync(): void {
    this.next = 0;
    this.lastMotorF = 0;
    this.lastFeedF = 0;
  }

  private rand(): number {
    this.noise = (this.noise * 16807) % 2147483647;
    return this.noise / 2147483647 * 2 - 1;
  }

  push(sl: SoundSlice): void {
    const ctx = this.ctx;
    if (!this.enabled || !ctx || !this.master || ctx.state !== 'running') return;
    if (!(sl.wall > 0) || !isFinite(sl.wall) || !(sl.t1 > sl.t0)) return;
    const fs = this.fs;
    const N = Math.min(Math.round(Math.min(sl.wall, 0.25) * fs), Math.round(0.25 * fs));
    if (N < 1) return;
    const T = this.tail.length;
    const buf = new Float32Array(N + T);
    buf.set(this.tail.subarray(0, Math.min(T, N + T)));

    // impacts → clicks, placed by mapping sim time onto the chunk
    const pinGain = 0.05 * this.mix.pins;
    if (pinGain > 0) {
      const ev = sl.events;
      const span = sl.t1 - sl.t0;
      for (let i = 0; i < ev.length; i += 3) {
        const pos = Math.floor(((ev[i] - sl.t0) / span) * N);
        if (pos < 0 || pos >= N) continue;
        const k = this.kernels[ev[i + 2] % KERNEL_VARIANTS];
        const g = pinGain * Math.min(1.8, ev[i + 1]);
        const lim = Math.min(k.length, buf.length - pos);
        for (let j = 0; j < lim; j++) buf[pos + j] += k[j] * g;
      }
    }

    // motors: step rate in sim time × playback speed = pitch heard
    const simDur = sl.t1 - sl.t0;
    const vCar = sl.carriageIn / simDur; // in/s, sim time
    const fCar = vCar * this.carriageSteps * sl.speed;
    const vFeed = sl.feedIn / simDur;
    const fFeed = vFeed * this.feedSteps * sl.speed;
    const nyq = fs / 2;
    const fade = (f: number) => (f < 30 ? f / 30 : f > nyq * 0.6 ? Math.max(0, 1 - (f - nyq * 0.6) / (nyq * 0.3)) : 1);
    const mGain = 0.05 * this.mix.motor;
    const fGain = 0.06 * this.mix.feed;
    const f0c = this.lastMotorF || fCar;
    const f0f = this.lastFeedF || fFeed;
    if ((mGain > 0 && (fCar > 1 || f0c > 1)) || (fGain > 0 && (fFeed > 1 || f0f > 1))) {
      for (let n = 0; n < N; n++) {
        const a = n / N;
        const fc = f0c + (fCar - f0c) * a;
        if (mGain > 0 && fc > 1) {
          this.motorPhase = (this.motorPhase + fc / fs) % 1;
          const p = this.motorPhase * 2 * Math.PI;
          // stepper: a buzzy fundamental with odd/even harmonics from the step current
          const tone = Math.sin(p) * 0.55 + Math.sin(2 * p) * 0.3 + Math.sin(3 * p) * 0.18 + Math.sin(5 * p) * 0.08;
          // belt and bearings: low rumble that grows with speed
          this.rumble += (this.rand() - this.rumble) * 0.02;
          const lvl = Math.min(1, fc / (this.carriageSteps * 12));
          buf[n] += mGain * lvl * (tone * fade(fc) + this.rumble * 2.2);
        }
        const ff = f0f + (fFeed - f0f) * a;
        if (fGain > 0 && ff > 1) {
          this.feedPhase = (this.feedPhase + ff / fs) % 1;
          // feed stepper: sharper, ratchety pulses
          const ph = this.feedPhase;
          const pulse = ph < 0.12 ? Math.sin((ph / 0.12) * Math.PI) : 0;
          buf[n] += fGain * fade(ff) * (pulse * 0.9 + this.rand() * 0.12);
        }
      }
    }
    this.lastMotorF = fCar;
    this.lastFeedF = fFeed;

    // queue it on the audio clock, contiguous with the previous chunk
    const now = ctx.currentTime;
    if (this.next < now + 0.02 || this.next > now + 0.4) this.next = now + 0.07;
    const ab = ctx.createBuffer(1, N, fs);
    ab.copyToChannel(buf.subarray(0, N), 0);
    const src = ctx.createBufferSource();
    src.buffer = ab;
    src.connect(this.master);
    src.start(this.next);
    this.next += N / fs;
    this.tail = buf.slice(N, N + T);
  }
}
