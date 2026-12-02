// All tweakable parameters. Units are in the field names' comments:
// page geometry in inches, small mechanical distances in mm, times in ms/µs.

export type Model = '9pin' | '24pin';
export type PaperType = 'letter' | 'a4' | 'continuous';
export type AdjacentRule = 'auto' | 'none' | 'split';
export type RecoveryMode = 'drop' | 'weak';
export type TestPattern = 'none' | 'alignment' | 'solid' | 'sampler';
export type ImageSource = 'none' | 'landscape' | 'testcard' | 'upload';
import type { DitherKind } from './driver/dither';

export interface Settings {
  seed: number;
  printer: {
    preset: PrinterId | 'custom'; // the printer the settings match, or custom once changed
    base: PrinterId; // the printer they were loaded from (densities, sound)
    model: Model;
    hDpi: number; // horizontal dots per inch (column spacing)
    bidirectional: boolean;
    adjacentRule: AdjacentRule; // how the driver handles pin recovery
    threshold: number; // coverage needed to fire a dot, 0..1
  };
  head: {
    pinDiameterMm: number;
    staggerMm: number; // horizontal offset of the second pin column (24-pin)
    fwStaggerErrorMm: number; // firmware's error when compensating stagger
  };
  carriage: {
    speed: number; // in/s while printing
    slewSpeed: number; // in/s for non-printing moves
    accel: number; // in/s²
    wobbleMm: number; // belt oscillation amplitude after acceleration
    wobbleHz: number;
    wobbleDamping: number; // damping ratio ζ
    jitterMm: number; // smooth random position error
    jitterHz: number;
    backlashMm: number;
  };
  pins: {
    flightMs: number; // fire → impact
    fwFlightMs: number; // flight time the firmware compensates for
    dwellMs: number; // contact time (smears dots along travel)
    recoveryMs: number; // minimum time before a pin can fire again
    recoveryMode: RecoveryMode;
    force: number; // nominal impact energy
    energyJitter: number; // relative σ
    timingJitterUs: number;
    yJitterMm: number;
    wear: number; // 0..1, random per-pin weakening
    brokenPin: number; // 0 = none, else pin number (1-based)
  };
  feed: {
    scaleErrorPct: number; // systematic over/under feed
    stepNoiseMm: number; // random error per feed (σ, scales with √steps)
    slipChance: number; // probability per feed
    slipMm: number;
  };
  ribbon: {
    lengthIn: number; // loop length
    ink: number; // saturation of a fresh ribbon, 0..1
    transfer: number; // ink mass transferred per unit energy
    depletion: number; // fraction of local ink removed per strike
    reinkSec: number; // time constant for ink wicking back
    advance: number; // ribbon travel per inch of carriage travel
    weavePitchMm: number;
    weaveAngle: number; // degrees
    weaveContrast: number; // 0..1
    haloMm: number; // fabric squeezed around the pin carries pressure this far
  };
  paper: {
    type: PaperType;
    inkDensity: number; // k in 1 − exp(−k·mass)
    bleedMm: number; // wicking radius
    bleed: number; // 0..1 amount of ink that wicks
    fiber: number; // visible fiber texture, 0..1
    absorbency: number; // how much fibers modulate ink, 0..1
    roughness: number; // surface pits that ink can't reach, 0..1
    featherMm: number; // how far ink wicks along fibres touching a dot
    ink: string; // ribbon ink colour
  };
  doc: {
    text: string;
    font: string;
    sizePt: number;
    lineHeight: number; // multiple of size
    marginIn: number;
    pattern: TestPattern;
  };
  sound: {
    volume: number; // 0..1
    pins: number;
    motor: number;
    feed: number;
  };
  image: {
    source: ImageSource;
    brightness: number; // −1..1, added in perceptual space
    contrast: number;
    gamma: number; // >1 lifts midtones
    linearize: boolean; // treat pixels as sRGB and print their reflectance
    dither: DitherKind;
    serpentine: boolean;
    lpi: number; // halftone screen frequency
    angle: number; // halftone screen angle, degrees
    dotGain: boolean; // compensate for dots being bigger than their cells
  };
}

export interface HeadGeometry {
  pins: number; // physical pins
  pinsUsed: number; // pins addressed in graphics mode (9-pin uses 8)
  pitchIn: number; // vertical pin pitch
  feedUnitIn: number; // smallest paper feed step
  staggered: boolean;
  dpiChoices: number[];
}

export const HEADS: Record<Model, HeadGeometry> = {
  '9pin': { pins: 9, pinsUsed: 8, pitchIn: 1 / 72, feedUnitIn: 1 / 216, staggered: false, dpiChoices: [60, 120, 240] },
  '24pin': { pins: 24, pinsUsed: 24, pitchIn: 1 / 180, feedUnitIn: 1 / 180, staggered: true, dpiChoices: [90, 180, 360] },
};

export interface PaperGeometry {
  widthIn: number;
  sheetIn: number; // sheet length (perforation spacing on continuous)
  tractor: boolean;
  stripIn: number; // tractor strip width each side
  sheets: number; // 1 for cut sheets, grows with content on continuous
}

export function paperGeometry(type: PaperType): PaperGeometry {
  switch (type) {
    case 'letter': return { widthIn: 8.5, sheetIn: 11, tractor: false, stripIn: 0, sheets: 1 };
    case 'a4': return { widthIn: 8.27, sheetIn: 11.69, tractor: false, stripIn: 0, sheets: 1 };
    case 'continuous': return { widthIn: 9.5, sheetIn: 11, tractor: true, stripIn: 0.5, sheets: 1 };
  }
}

export const SAMPLE_TEXT = `MEMORANDUM

To:    Accounts Receivable
From:  Data Processing, Room 214
Date:  14 March 1987
Re:    Month-end statements

The statement run is scheduled for Friday night. Please have all invoices posted to the ledger by 4:00 PM so the batch can start on time. The printer will need a fresh ribbon and two boxes of 9.5 x 11 continuous forms.

Customers with balances over 90 days will receive the yellow reminder insert. A full aging report will be on your desk Monday morning.

  ACCOUNT   NAME                 BALANCE   DAYS
  10-4471   Harlan Supply Co.   1,204.50     34
  10-4502   Midwest Fastener    3,880.00     62
  10-4519   Oakridge Mills        415.75     95
  10-4533   Prairie Electric    2,067.10     12

Thank you for your help.`;

export const IMAGE_CAPTION = `PLATE 4. Evening on the lake.

Printed in graphics mode: the driver samples the picture on the head's own dot grid, corrects for dot gain and dithers it before sending pin columns to the printer.`;

export const CHARSET_TEXT = (() => {
  let s = '';
  for (let c = 32; c < 127; c++) {
    s += String.fromCharCode(c);
    if ((c - 31) % 32 === 0) s += '\n';
  }
  return `CHARACTER SET\n\n${s}\n\nThe quick brown fox jumps over the lazy dog.\nTHE QUICK BROWN FOX JUMPS OVER THE LAZY DOG.\n0123456789 +-*/=<> ()[]{} @#$%&`;
})();

export function defaultSettings(model: Model = '9pin'): Settings {
  const s: Settings = {
    seed: 1987,
    printer: { preset: model === '24pin' ? 'lq500' : 'imagewriter2', base: model === '24pin' ? 'lq500' : 'imagewriter2', model, hDpi: 120, bidirectional: true, adjacentRule: 'auto', threshold: 0.35 },
    head: { pinDiameterMm: 0.34, staggerMm: 0, fwStaggerErrorMm: 0 },
    carriage: {
      speed: 10, slewSpeed: 20, accel: 400,
      wobbleMm: 0.03, wobbleHz: 45, wobbleDamping: 0.12,
      jitterMm: 0.01, jitterHz: 30, backlashMm: 0.04,
    },
    pins: {
      flightMs: 0.3, fwFlightMs: 0.28, dwellMs: 0.1, recoveryMs: 0.55, recoveryMode: 'drop',
      force: 1, energyJitter: 0.06, timingJitterUs: 4, yJitterMm: 0.008, wear: 0.15, brokenPin: 0,
    },
    feed: { scaleErrorPct: 0.3, stepNoiseMm: 0.004, slipChance: 0, slipMm: 0.1 },
    ribbon: {
      lengthIn: 360, ink: 0.9, transfer: 1, depletion: 0.05, reinkSec: 10, advance: 0.25,
      weavePitchMm: 0.12, weaveAngle: 12, weaveContrast: 0.35, haloMm: 0.008,
    },
    paper: { type: 'continuous', inkDensity: 4, bleedMm: 0.04, bleed: 0, fiber: 0.4, absorbency: 0.35, roughness: 0.5, featherMm: 0.012, ink: 'black' },
    doc: { text: IMAGE_CAPTION, font: 'Courier Prime', sizePt: 12, lineHeight: 1.2, marginIn: 0.75, pattern: 'none' },
    sound: { volume: 0.7, pins: 1, motor: 0.6, feed: 0.6 },
    image: {
      source: 'landscape', brightness: 0, contrast: 1, gamma: 1, linearize: true,
      dither: 'floyd', serpentine: true, lpi: 18, angle: 45, dotGain: true,
    },
  };
  applyModel(s, model);
  return s;
}

/** Switch head model, resetting the parameters that belong to that head. */
// ---- printer presets ----
// Published specs (pin count, wire size, graphics densities, rated speed) set the head and
// modes; timings nobody publishes (flight, recovery, acceleration) are plausible estimates,
// so each preset is "modelled on" its printer rather than a measured replica.

export type PrinterId = 'fx80' | 'imagewriter2' | 'ml320' | 'lq500' | 'kxp1124';

export interface PrinterPreset {
  name: string; // menu label
  short: string; // header label
  model: Model;
  dpi: number[]; // horizontal graphics densities the printer offers
  hDpi: number; // default density
  speed: number; // in/s while printing graphics
  slewSpeed: number;
  accel: number;
  pinDiameterMm: number;
  staggerMm: number;
  flightMs: number;
  fwFlightMs: number;
  recoveryMs: number;
  wear: number;
  ink: number;
  sound: { carriageSteps: number; feedSteps: number; click: number }; // steps/in, steps/in, click pitch ×
  note: string;
}

export const PRINTERS: Record<PrinterId, PrinterPreset> = {
  fx80: {
    name: 'Epson FX-80 (9-pin)', short: 'Epson FX-80', model: '9pin', dpi: [60, 120, 240], hDpi: 120,
    speed: 10, slewSpeed: 20, accel: 400, pinDiameterMm: 0.34, staggerMm: 0,
    flightMs: 0.3, fwFlightMs: 0.28, recoveryMs: 0.55, wear: 0.15, ink: 0.9,
    sound: { carriageSteps: 120, feedSteps: 216, click: 1 },
    note: 'The classic 9-pin: 160 cps text, bit-image graphics up to 240 dpi.',
  },
  imagewriter2: {
    name: 'Apple ImageWriter II (9-pin)', short: 'ImageWriter II', model: '9pin', dpi: [72, 80, 96, 107, 120, 136, 144, 160], hDpi: 144,
    speed: 12, slewSpeed: 24, accel: 500, pinDiameterMm: 0.3, staggerMm: 0,
    flightMs: 0.26, fwFlightMs: 0.25, recoveryMs: 0.42, wear: 0.1, ink: 0.85,
    sound: { carriageSteps: 144, feedSteps: 216, click: 1.15 },
    note: 'Apple’s 9-pin: up to 250 cps draft, graphics densities from 72 to 160 dpi.',
  },
  ml320: {
    name: 'Okidata Microline 320 (9-pin)', short: 'Microline 320', model: '9pin', dpi: [72, 144, 288], hDpi: 144,
    speed: 18, slewSpeed: 30, accel: 900, pinDiameterMm: 0.34, staggerMm: 0,
    flightMs: 0.22, fwFlightMs: 0.21, recoveryMs: 0.35, wear: 0.12, ink: 0.9,
    sound: { carriageSteps: 120, feedSteps: 216, click: 0.9 },
    note: 'Fast office 9-pin: 0.34 mm wires, up to 435 cps draft, 288 dpi graphics.',
  },
  lq500: {
    name: 'Epson LQ-500 (24-pin)', short: 'Epson LQ-500', model: '24pin', dpi: [90, 180, 360], hDpi: 180,
    speed: 8, slewSpeed: 18, accel: 350, pinDiameterMm: 0.2, staggerMm: 1.0,
    flightMs: 0.25, fwFlightMs: 0.24, recoveryMs: 0.45, wear: 0.1, ink: 0.9,
    sound: { carriageSteps: 180, feedSteps: 180, click: 1.3 },
    note: 'Entry 24-pin “letter quality” printer: graphics up to 360 × 180 dpi.',
  },
  kxp1124: {
    name: 'Panasonic KX-P1124 (24-pin)', short: 'KX-P1124', model: '24pin', dpi: [90, 180, 360], hDpi: 180,
    speed: 9, slewSpeed: 20, accel: 400, pinDiameterMm: 0.22, staggerMm: 1.2,
    flightMs: 0.24, fwFlightMs: 0.23, recoveryMs: 0.42, wear: 0.12, ink: 0.9,
    sound: { carriageSteps: 180, feedSteps: 180, click: 1.2 },
    note: 'Popular 24-pin: 192 cps draft, 360 dpi.',
  },
};

/** Load a printer preset: head, densities, mechanics, ribbon and sound character. */
export function applyPreset(s: Settings, id: PrinterId): void {
  const p = PRINTERS[id] ?? PRINTERS.imagewriter2;
  s.printer.preset = id;
  s.printer.base = id;
  s.printer.model = p.model;
  s.printer.hDpi = p.hDpi;
  s.head.pinDiameterMm = p.pinDiameterMm;
  s.head.staggerMm = p.staggerMm;
  s.head.fwStaggerErrorMm = 0;
  s.carriage.speed = p.speed;
  s.carriage.slewSpeed = p.slewSpeed;
  s.carriage.accel = p.accel;
  s.pins.flightMs = p.flightMs;
  s.pins.fwFlightMs = p.fwFlightMs;
  s.pins.recoveryMs = p.recoveryMs;
  s.pins.wear = p.wear;
  s.pins.brokenPin = 0;
  s.ribbon.ink = p.ink;
}

/** Kept for older callers: pick the default printer for a head type. */
export function applyModel(s: Settings, model: Model): void {
  applyPreset(s, model === '24pin' ? 'lq500' : 'imagewriter2');
}

/** Do the settings still match what this preset would set? */
export function matchesPreset(s: Settings, id: PrinterId): boolean {
  const p = PRINTERS[id];
  const eq = (a: number, b: number) => Math.abs(a - b) < 1e-6;
  return s.printer.model === p.model && eq(s.printer.hDpi, p.hDpi)
    && eq(s.head.pinDiameterMm, p.pinDiameterMm) && eq(s.head.staggerMm, p.staggerMm) && eq(s.head.fwStaggerErrorMm, 0)
    && eq(s.carriage.speed, p.speed) && eq(s.carriage.slewSpeed, p.slewSpeed) && eq(s.carriage.accel, p.accel)
    && eq(s.pins.flightMs, p.flightMs) && eq(s.pins.fwFlightMs, p.fwFlightMs) && eq(s.pins.recoveryMs, p.recoveryMs)
    && eq(s.pins.wear, p.wear) && s.pins.brokenPin === 0 && eq(s.ribbon.ink, p.ink);
}

export const MM = 1 / 25.4; // inches per mm
