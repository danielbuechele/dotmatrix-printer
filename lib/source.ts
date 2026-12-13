// What the driver prints from: anything that can paint a strip of the page
// (in paper inches) into pixels on request.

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
