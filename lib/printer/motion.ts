// Trapezoidal (or triangular, for short hops) carriage move.

export class Move {
  readonly dir: number;
  readonly ta: number; // accel duration
  readonly tc: number; // cruise duration
  readonly vPeak: number;
  readonly duration: number;
  readonly dAcc: number;

  constructor(readonly t0: number, readonly x0: number, readonly x1: number, vmax: number, readonly a: number) {
    const d = Math.abs(x1 - x0);
    this.dir = x1 >= x0 ? 1 : -1;
    this.ta = Math.min(vmax / a, Math.sqrt(d / a));
    this.vPeak = a * this.ta;
    this.dAcc = 0.5 * a * this.ta * this.ta;
    this.tc = this.vPeak > 0 ? Math.max(0, d - 2 * this.dAcc) / this.vPeak : 0;
    this.duration = 2 * this.ta + this.tc;
  }

  get t1(): number {
    return this.t0 + this.duration;
  }

  /** start of constant-velocity section */
  get cruiseT(): number {
    return this.t0 + this.ta;
  }

  get cruiseX(): number {
    return this.x0 + this.dir * this.dAcc;
  }

  pos(t: number): number {
    const tau = Math.min(Math.max(t - this.t0, 0), this.duration);
    const { a, ta, tc, vPeak, dir } = this;
    let s: number;
    if (tau < ta) s = 0.5 * a * tau * tau;
    else if (tau < ta + tc) s = this.dAcc + vPeak * (tau - ta);
    else {
      const td = tau - ta - tc;
      s = this.dAcc + vPeak * tc + vPeak * td - 0.5 * a * td * td;
    }
    return this.x0 + dir * s;
  }

  /** signed velocity */
  vel(t: number): number {
    const tau = t - this.t0;
    if (tau <= 0 || tau >= this.duration) return 0;
    const { a, ta, tc, vPeak, dir } = this;
    if (tau < ta) return dir * a * tau;
    if (tau < ta + tc) return dir * vPeak;
    return dir * (vPeak - a * (tau - ta - tc));
  }
}
