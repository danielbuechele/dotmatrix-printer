// The ribbon as a 2D ink map: position along the loop (u) × height across it (v).
// Each strike takes ink from the spot it hits; ink wicks back over time
// (evaluated lazily per cell from the time it was last touched).

export const RIBBON_HEIGHT_IN = 0.5;
const DU = 0.01; // cell size along the ribbon, inches
const DV = 0.004; // cell size across the ribbon, inches

export interface RibbonParams {
  lengthIn: number;
  ink: number;
  depletion: number;
  reinkSec: number;
}

export class Ribbon {
  readonly nu: number;
  readonly nv: number;
  readonly ink: Float32Array;
  readonly last: Float32Array;

  constructor(private p: RibbonParams) {
    this.nu = Math.max(8, Math.ceil(p.lengthIn / DU));
    this.nv = Math.ceil(RIBBON_HEIGHT_IN / DV);
    this.ink = new Float32Array(this.nu * this.nv).fill(p.ink);
    this.last = new Float32Array(this.nu * this.nv);
  }

  get lengthIn(): number {
    return this.nu * DU;
  }

  private cell(u: number, v: number): number {
    const iu = ((Math.floor(u / DU) % this.nu) + this.nu) % this.nu;
    const iv = Math.min(this.nv - 1, Math.max(0, Math.floor(v / DV)));
    return iv * this.nu + iu;
  }

  private recovered(i: number, t: number): number {
    const dt = t - this.last[i];
    const cap = this.p.ink;
    if (dt <= 0 || this.p.reinkSec <= 0) return this.ink[i];
    return cap - (cap - this.ink[i]) * Math.exp(-dt / this.p.reinkSec);
  }

  /** Strike at (u, v) with the given energy. Returns the ink available before depletion. */
  strike(u: number, v: number, t: number, energy: number): number {
    const i = this.cell(u, v);
    const ink = this.recovered(i, t);
    this.ink[i] = ink * Math.max(0, 1 - this.p.depletion * energy);
    this.last[i] = t;
    return ink;
  }

  /** Current ink at a cell (for display). */
  peek(iu: number, iv: number, t: number): number {
    return this.recovered(iv * this.nu + iu, t);
  }
}
