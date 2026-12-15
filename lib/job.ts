// Glue between Settings and the pipeline: what the driver and renderer need,
// derived from one Settings object. Shared by every page that prints.

import { Settings, PaperGeometry, HEADS, MM } from './config';
import { drive, DriverOptions, Command } from './driver/driver';
import type { RasterSource } from './source';
import type { RenderParams } from './render/renderer';

/** Ribbon ink colours (sRGB 0..1) for `settings.paper.ink`. */
export const INKS: Record<string, [number, number, number]> = {
  black: [0.1, 0.1, 0.13],
  violet: [0.24, 0.17, 0.34],
  blue: [0.13, 0.2, 0.46],
  red: [0.62, 0.13, 0.11],
};

/** Slightly warm office paper. */
export const PAPER_COLOR: [number, number, number] = [0.972, 0.966, 0.943];

/** Time between two dot columns, in ms. */
export function colPeriodMs(s: Settings): number {
  return 1000 / (s.printer.hDpi * s.carriage.speed);
}

/** Should the driver split bands so no pin fires on consecutive columns? */
export function needsSplit(s: Settings): boolean {
  const r = s.printer.adjacentRule;
  return r === 'split' || (r === 'auto' && colPeriodMs(s) < s.pins.recoveryMs);
}

/** Nominal printed dot area ÷ dot cell area: how much each dot overflows its cell. */
export function dotGain(s: Settings): number {
  const g = HEADS[s.printer.model];
  const r = ((s.head.pinDiameterMm * MM) / 2) * (0.9 + 0.22 * Math.min(s.pins.force, 1.6));
  return (Math.PI * r * r) / (g.pitchIn / s.printer.hDpi);
}

export function driverOptions(s: Settings): DriverOptions {
  const g = HEADS[s.printer.model];
  const im = s.image;
  return {
    hDpi: s.printer.hDpi, pins: g.pinsUsed, pitchIn: g.pitchIn, feedUnitIn: g.feedUnitIn, threshold: s.printer.threshold, split: needsSplit(s),
    image: {
      dither: im.dither, serpentine: im.serpentine, lpi: im.lpi, angleDeg: im.angle,
      brightness: im.brightness, contrast: im.contrast, gamma: im.gamma, linearize: im.linearize,
      dotGain: im.dotGain ? dotGain(s) : 0, seed: s.seed,
    },
    color: s.ribbon.type === 'cmyk' ? { blackGen: im.blackGen, passes: s.ribbon.colorPasses } : undefined,
  };
}

/** The command stream for printing `src` with these settings. */
export function createJob(src: RasterSource, s: Settings): Generator<Command> {
  return drive(src, driverOptions(s));
}

export interface RenderLook {
  /** colour around the sheet (sRGB 0..1) */
  bg: [number, number, number];
  /** override the black ribbon colour; defaults to INKS[settings.paper.ink] */
  ink?: [number, number, number];
  /** defaults to PAPER_COLOR */
  paperColor?: [number, number, number];
}

export function renderParams(s: Settings, paper: PaperGeometry, look: RenderLook): RenderParams {
  return {
    inkDensity: s.paper.inkDensity,
    bleedIn: s.paper.bleedMm * MM,
    bleed: s.paper.bleed,
    fiber: s.paper.fiber,
    absorbency: s.paper.absorbency,
    weavePitchIn: s.ribbon.weavePitchMm * MM,
    weaveAngleRad: (s.ribbon.weaveAngle * Math.PI) / 180,
    weaveContrast: s.ribbon.weaveContrast,
    roughness: s.paper.roughness,
    featherIn: s.paper.featherMm * MM,
    haloIn: s.ribbon.haloMm * MM,
    ink: look.ink ?? INKS[s.paper.ink] ?? INKS.black,
    paperColor: look.paperColor ?? PAPER_COLOR,
    bg: look.bg,
    paper,
  };
}
