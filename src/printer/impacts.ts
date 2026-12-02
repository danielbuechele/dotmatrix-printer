// Impacts are the source of truth for rendering: everything needed to draw a
// dot at any zoom, captured at the moment it happened.

export const IMPACT_FLOATS = 12;
// layout: x, y, radius, mass, smearX, smearY, ribbonU, ribbonV, plane, wear, pin, energy

export const CHUNK = 2048; // impacts per culling chunk

export class ImpactStore {
  data = new Float32Array(IMPACT_FLOATS * 65536);
  count = 0;
  /** per-chunk bounds (minX, minY, maxX, maxY) so renderers can skip off-screen work */
  bounds = new Float32Array(4 * 64);
  /** bumps when the store is cleared, so renderers know to start over */
  generation = 0;

  clear(): void {
    this.count = 0;
    this.generation++;
  }

  push(x: number, y: number, r: number, mass: number, sx: number, sy: number, u: number, v: number, plane: number, wear: number, pin: number, energy: number): void {
    if ((this.count + 1) * IMPACT_FLOATS > this.data.length) {
      const next = new Float32Array(this.data.length * 2);
      next.set(this.data);
      this.data = next;
    }
    const ci = (this.count / CHUNK) | 0;
    if ((ci + 1) * 4 > this.bounds.length) {
      const nb = new Float32Array(this.bounds.length * 2);
      nb.set(this.bounds);
      this.bounds = nb;
    }
    const b = this.bounds;
    const pad = r + Math.abs(sx);
    if (this.count % CHUNK === 0) {
      b[ci * 4] = x - pad; b[ci * 4 + 1] = y - pad; b[ci * 4 + 2] = x + pad; b[ci * 4 + 3] = y + pad;
    } else {
      b[ci * 4] = Math.min(b[ci * 4], x - pad);
      b[ci * 4 + 1] = Math.min(b[ci * 4 + 1], y - pad);
      b[ci * 4 + 2] = Math.max(b[ci * 4 + 2], x + pad);
      b[ci * 4 + 3] = Math.max(b[ci * 4 + 3], y + pad);
    }
    const o = this.count * IMPACT_FLOATS;
    const d = this.data;
    d[o] = x; d[o + 1] = y; d[o + 2] = r; d[o + 3] = mass;
    d[o + 4] = sx; d[o + 5] = sy; d[o + 6] = u; d[o + 7] = v;
    d[o + 8] = plane; d[o + 9] = wear; d[o + 10] = pin; d[o + 11] = energy;
    this.count++;
  }
}
