// App wiring: settings → document → driver → printer sim → renderer, plus
// the transport (speed slider), view controls and parameter panel.

import { defaultSettings, applyPreset, matchesPreset, PRINTERS, PrinterId, HEADS, Settings, SAMPLE_TEXT, CHARSET_TEXT, IMAGE_CAPTION, MM } from './config';
import { builtinImages, ImageSet, Bitmap } from './source/images';
import { DITHERS } from './driver/dither';
import { SourceDocument, FONTS } from './source/document';
import { drive, DriverOptions } from './driver/driver';
import { PrinterSim } from './printer/printer';
import { ImpactStore } from './printer/impacts';
import { Renderer, View, RenderParams } from './render/renderer';
import { Panel, Kind, el } from './ui/panel';
import { PrinterSound } from './audio/sound';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const INKS: Record<string, [number, number, number]> = {
  black: [0.1, 0.1, 0.13],
  violet: [0.24, 0.17, 0.34],
  blue: [0.13, 0.2, 0.46],
  red: [0.62, 0.13, 0.11],
};
const PAPER_COLOR: [number, number, number] = [0.972, 0.966, 0.943];

const s: Settings = defaultSettings('9pin');
const store = new ImpactStore();
let doc: SourceDocument | null = null;
let sim: PrinterSim | null = null;
let simSettings: Settings = s;
let running = true;
let finishing = false;
let speed = 1;
let maxSpeed = false;
const view: View = { cx: 4.75, cy: 3, scale: 60 };

const stage = $('stage');
const glCanvas = $<HTMLCanvasElement>('gl');
let renderer: Renderer | null = null;
try {
  renderer = new Renderer(glCanvas);
} catch (e) {
  const msg = $('glerr');
  msg.hidden = false;
  msg.textContent = `Can't start the paper renderer: ${(e as Error).message}`;
}
const images: ImageSet = { ...builtinImages(), upload: null };

// ---------- helpers ----------

function colPeriodMs(): number {
  return 1000 / (s.printer.hDpi * s.carriage.speed);
}

function needsSplit(): boolean {
  const r = s.printer.adjacentRule;
  return r === 'split' || (r === 'auto' && colPeriodMs() < s.pins.recoveryMs);
}

/** Nominal printed dot area ÷ dot cell area: how much each dot overflows its cell. */
function dotGain(): number {
  const g = HEADS[s.printer.model];
  const r = ((s.head.pinDiameterMm * MM) / 2) * (0.9 + 0.22 * Math.min(s.pins.force, 1.6));
  return (Math.PI * r * r) / (g.pitchIn / s.printer.hDpi);
}

function driverOpts(): DriverOptions {
  const g = HEADS[s.printer.model];
  const im = s.image;
  return {
    hDpi: s.printer.hDpi, pins: g.pinsUsed, pitchIn: g.pitchIn, feedUnitIn: g.feedUnitIn, threshold: s.printer.threshold, split: needsSplit(),
    image: {
      dither: im.dither, serpentine: im.serpentine, lpi: im.lpi, angleDeg: im.angle,
      brightness: im.brightness, contrast: im.contrast, gamma: im.gamma, linearize: im.linearize,
      dotGain: im.dotGain ? dotGain() : 0, seed: s.seed,
    },
  };
}

let bg: [number, number, number] = [0.45, 0.44, 0.41];
let accent = '#2fbf4a';
function readTheme(): void {
  const cs = getComputedStyle(stage);
  const m = cs.backgroundColor.match(/[\d.]+/g);
  if (m) bg = [Number(m[0]) / 255, Number(m[1]) / 255, Number(m[2]) / 255];
  accent = getComputedStyle(document.documentElement).getPropertyValue('--led').trim() || accent;
}

function renderParams(): RenderParams {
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
    ink: INKS[s.paper.ink] ?? INKS.black,
    paperColor: PAPER_COLOR,
    bg,
    paper: doc ? doc.paper : { widthIn: 9.5, sheetIn: 11, tractor: true, stripIn: 0.5, sheets: 1 },
  };
}

// ---------- job control ----------

let jobToken = 0;
let docGen = 0;
async function reprint(rebuildDoc: boolean): Promise<void> {
  const token = ++jobToken;
  if (rebuildDoc || !doc) {
    const d = await SourceDocument.create(s, images);
    if (token !== jobToken) return;
    doc = d;
    docGen++;
  }
  simSettings = structuredClone(s);
  store.clear();
  sim = new PrinterSim(simSettings, drive(doc!, driverOpts()), store);
  sim.audioLog = [];
  sound.resync();
  running = true;
  finishing = false;
  updateTransport();
  updateNotes();
}

let timer = 0;
function onChange(kind: Kind, key: string): void {
  if (kind === 'model') {
    sound.setPrinter(PRINTERS[s.printer.base].sound);
    buildPanel();
  }
  if (kind !== 'model') syncPresetName();
  if (kind === 'doc') syncDocPreset();
  updateNotes();
  if (kind === 'render') { sound.setMix({ ...s.sound }); return; } // composite or sound only: applies instantly, no reprint
  clearTimeout(timer);
  const rebuild = kind === 'doc' || key === 'type';
  timer = window.setTimeout(() => void reprint(rebuild), kind === 'doc' ? 350 : 160);
}

// ---------- transport ----------

const speedInput = $<HTMLInputElement>('speed');
const speedOut = $('speedOut');
// Useful playback rates on a 1-2-5 scale. At 0.05× a 7-inch line takes ~15 s, slow enough to
// watch dots land; finer than that, Step is the better tool. Max runs as fast as the machine allows.
const SPEEDS = [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, Infinity];
const SPEED_DEFAULT = SPEEDS.indexOf(1);
function readSpeed(): void {
  const i = Math.min(SPEEDS.length - 1, Math.max(0, Math.round(Number(speedInput.value))));
  speed = SPEEDS[i];
  maxSpeed = !isFinite(speed);
  speedOut.textContent = maxSpeed ? 'Max' : `${speed}×`;
  speedInput.setAttribute('aria-valuetext', maxSpeed ? 'Maximum speed' : `${speed} times real time`);
}
const SPEED_KEY = 'dotmatrix.speed2';
speedInput.addEventListener('input', () => {
  readSpeed();
  try { localStorage.setItem(SPEED_KEY, speedInput.value); } catch { /* storage unavailable */ }
});
// restore the last speed, else real time
let savedSpeed: string | null = null;
try { savedSpeed = localStorage.getItem(SPEED_KEY); } catch { /* storage unavailable */ }
const savedIdx = savedSpeed === null ? NaN : Number(savedSpeed);
speedInput.value = String(Number.isInteger(savedIdx) && savedIdx >= 0 && savedIdx < SPEEDS.length ? savedIdx : SPEED_DEFAULT);
readSpeed();

const ICON_PLAY = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M6 4v12l10-6z"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="5" y="4" width="3.4" height="12" rx=".8"/><rect x="11.6" y="4" width="3.4" height="12" rx=".8"/></svg>';
const tpPlay = $<HTMLButtonElement>('tpPlay');

function updateTransport(): void {
  const done = !sim || sim.done;
  const playing = running && !done;
  tpPlay.innerHTML = playing ? ICON_PAUSE : ICON_PLAY;
  const label = playing ? 'Pause' : done ? 'Print again' : 'Resume';
  tpPlay.setAttribute('aria-label', label);
  tpPlay.title = `${label} (Space)`;
  ($('tpStep') as HTMLButtonElement).disabled = done;
  ($('tpFinish') as HTMLButtonElement).disabled = done;
  const state = !sim ? 'idle' : done ? 'done' : playing ? (finishing ? 'finishing' : 'printing') : 'paused';
  $('tpState').dataset.s = state === 'finishing' ? 'printing' : state;
  tpPlay.dataset.s = state === 'finishing' ? 'printing' : state;
}

function togglePlay(): void {
  if (!sim || sim.done) {
    void reprint(false);
    return;
  }
  running = !running;
  updateTransport();
}

updateTransport();
$('tpAgain').addEventListener('click', () => void reprint(true));
tpPlay.addEventListener('click', togglePlay);
$('tpStep').addEventListener('click', () => {
  if (!sim || sim.done) return;
  running = false;
  const before = sliceStart(sim);
  sim.advanceTo(sim.nextEventTime());
  // a step is played back as a short, real-time click
  pushSound(sim, before, 0.03);
  updateTransport();
});
$('tpFinish').addEventListener('click', () => {
  finishing = true;
  running = true;
  updateTransport();
});
window.addEventListener('keydown', e => {
  const t = e.target as HTMLElement;
  if (t && /INPUT|TEXTAREA|SELECT/.test(t.tagName)) return;
  if (e.code === 'Space') {
    e.preventDefault();
    togglePlay();
  }
});

// ---------- view ----------

function paperW(): number {
  return doc ? doc.paper.widthIn : 9.5;
}

/**
 * Fit the paper's width to the stage. Keeps the part of the page that was in
 * the middle of the view (or shows the top of the sheet on first load), and
 * never scrolls above the top edge of the paper.
 */
function fitWidth(keepY = true): void {
  const scale = Math.max(10, stage.clientWidth / (paperW() + 0.8));
  const halfH = stage.clientHeight / 2 / scale;
  const top = halfH - 0.3; // centre that puts the sheet's top edge just below the view's top
  view.scale = scale;
  view.cx = paperW() / 2;
  view.cy = keepY ? Math.max(top, view.cy) : top;
}

// Clicking the zoom readout resets the zoom; it's marked once the view is zoomed
let zoomed = false;
const resetBtn = $<HTMLButtonElement>('zoomBtn');
function setZoomed(on: boolean): void {
  zoomed = on;
  resetBtn.classList.toggle('zoomed', on);
  resetBtn.title = on ? 'Reset zoom' : 'Zoom level';
}
resetBtn.addEventListener('click', () => {
  fitWidth(true);
  setZoomed(false);
});
// while not zoomed, keep the paper fitted when the stage changes size
new ResizeObserver(() => { if (!zoomed && doc) fitWidth(true); }).observe(stage);

/** True for anything that is a control rather than the paper itself. */
function onControl(t: EventTarget | null): boolean {
  return t instanceof Element && !!t.closest('button, input, select, label, .tp, .viewkeys, .cam');
}

function zoomAt(mx: number, my: number, factor: number): void {
  const ns = Math.min(40000, Math.max(8, view.scale * factor));
  const W = stage.clientWidth;
  const H = stage.clientHeight;
  const px = view.cx + (mx - W / 2) / view.scale;
  const py = view.cy + (my - H / 2) / view.scale;
  if (ns !== view.scale) setZoomed(true);
  view.scale = ns;
  view.cx = px - (mx - W / 2) / ns;
  view.cy = py - (my - H / 2) / ns;
}

stage.addEventListener('wheel', e => {
  if (onControl(e.target)) return;
  e.preventDefault();
  const r = stage.getBoundingClientRect();
  // Trackpad pinches arrive as ctrl+wheel with small deltas: give them a much
  // higher gain so the page tracks the fingers. Mouse wheels: ~15% per notch.
  const k = e.ctrlKey ? 0.012 : e.deltaMode === 1 ? 0.05 : 0.0016;
  const dy = Math.max(-200, Math.min(200, e.deltaY));
  zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-dy * k));
}, { passive: false });

// Safari reports trackpad pinches as gesture events with a running scale
let gestureScale = 1;
type GestureEv = Event & { scale: number; clientX: number; clientY: number };
stage.addEventListener('gesturestart', e => {
  e.preventDefault();
  gestureScale = (e as GestureEv).scale || 1;
});
stage.addEventListener('gesturechange', e => {
  e.preventDefault();
  // iOS also reports touch pinches as gestures; those are already handled from the
  // fingers' pointer events, so only trackpad pinches (no pointers down) zoom here
  if (pointers.size > 0) return;
  const g = e as GestureEv;
  const r = stage.getBoundingClientRect();
  zoomAt(g.clientX - r.left, g.clientY - r.top, g.scale / gestureScale);
  gestureScale = g.scale;
});
stage.addEventListener('gestureend', e => e.preventDefault());

const pointers = new Map<number, { x: number; y: number }>();
// two-finger gesture: zooms by the change in finger spread and pans by the midpoint's movement
let pinch: { d: number; mx: number; my: number } | null = null;
function pinchState(): { d: number; mx: number; my: number } {
  const [a, b] = [...pointers.values()];
  return { d: Math.hypot(a.x - b.x, a.y - b.y), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
}
stage.addEventListener('pointerdown', e => {
  // controls floating over the paper (transport, view keys) get their own input
  if (onControl(e.target)) return;
  stage.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  pinch = pointers.size === 2 ? pinchState() : null;
});
stage.addEventListener('pointermove', e => {
  const p = pointers.get(e.pointerId);
  if (!p) return;
  if (pointers.size === 1) {
    view.cx -= (e.clientX - p.x) / view.scale;
    view.cy -= (e.clientY - p.y) / view.scale;
  }
  p.x = e.clientX;
  p.y = e.clientY;
  if (pointers.size === 2 && pinch) {
    const r = stage.getBoundingClientRect();
    const now = pinchState();
    view.cx -= (now.mx - pinch.mx) / view.scale;
    view.cy -= (now.my - pinch.my) / view.scale;
    if (pinch.d > 0 && now.d > 0) zoomAt(now.mx - r.left, now.my - r.top, now.d / pinch.d);
    pinch = now;
  }
});
const endPointer = (e: PointerEvent) => {
  pointers.delete(e.pointerId);
  // lifting one finger of a pinch hands over to a one-finger pan from where that finger is
  pinch = pointers.size === 2 ? pinchState() : null;
};
stage.addEventListener('pointerup', endPointer);
stage.addEventListener('pointercancel', endPointer);

// ---------- original (source) view ----------

const srcCanvas = $<HTMLCanvasElement>('src');
const srcCtx = srcCanvas.getContext('2d')!;
let srcKey = '';
// "Original" key latches the source view on; holding O peeks at it
let latched = false;
let peek = false;
let showOriginal = false;
const origBtn = $('origBtn');

function applyOriginal(): void {
  const show = latched || peek;
  if (show && !showOriginal) srcKey = '';
  showOriginal = show;
  srcCanvas.hidden = !show;
  origBtn.setAttribute('aria-pressed', String(show));
}

origBtn.addEventListener('click', () => {
  latched = !latched;
  applyOriginal();
});
window.addEventListener('keydown', e => {
  const t = e.target as HTMLElement;
  if (t && /INPUT|TEXTAREA|SELECT/.test(t.tagName)) return;
  if ((e.key === 'o' || e.key === 'O') && !e.repeat) { peek = true; applyOriginal(); }
});
window.addEventListener('keyup', e => {
  if (e.key === 'o' || e.key === 'O') { peek = false; applyOriginal(); }
});
window.addEventListener('blur', () => { if (peek) { peek = false; applyOriginal(); } });
applyOriginal();

/** Draw the source document at the current view, on the same paper. */
function drawOriginal(): void {
  if (!showOriginal || !doc) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const W = Math.max(1, Math.round(stage.clientWidth * dpr));
  const H = Math.max(1, Math.round(stage.clientHeight * dpr));
  const key = `${W},${H},${view.cx},${view.cy},${view.scale},${docGen},${bg.join()}`;
  if (key === srcKey) return;
  srcKey = key;
  if (srcCanvas.width !== W || srcCanvas.height !== H) {
    srcCanvas.width = W;
    srcCanvas.height = H;
  }
  const ctx = srcCtx;
  const sc = view.scale * dpr;
  const ox = view.cx - W / 2 / sc;
  const oy = view.cy - H / 2 / sc;
  const X = (x: number) => (x - ox) * sc;
  const Y = (y: number) => (y - oy) * sc;
  const desk = getComputedStyle(stage).backgroundColor;
  const g = doc.paper;
  const len = g.sheets * g.sheetIn;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = desk;
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = `rgb(${PAPER_COLOR.map(v => Math.round(v * 255)).join(',')})`;
  ctx.fillRect(X(0), Y(0), g.widthIn * sc, len * sc);
  if (g.tractor) {
    ctx.fillStyle = desk;
    const y0 = Math.max(0, Math.floor(oy / 0.5));
    const y1 = Math.min(len / 0.5, Math.ceil((oy + H / sc) / 0.5));
    for (let k = y0; k < y1; k++) {
      for (const hx of [g.stripIn / 2, g.widthIn - g.stripIn / 2]) {
        ctx.beginPath();
        ctx.arc(X(hx), Y((k + 0.5) * 0.5), 0.078 * sc, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.strokeStyle = 'rgba(0,0,0,0.18)';
    ctx.lineWidth = Math.max(1, 0.004 * sc);
    ctx.setLineDash([0.025 * sc, 0.02 * sc]);
    ctx.beginPath();
    for (const lx of [g.stripIn, g.widthIn - g.stripIn]) {
      ctx.moveTo(X(lx), Y(0));
      ctx.lineTo(X(lx), Y(len));
    }
    for (let k = 1; k < g.sheets; k++) {
      ctx.moveTo(X(0), Y(k * g.sheetIn));
      ctx.lineTo(X(g.widthIn), Y(k * g.sheetIn));
    }
    ctx.stroke();
    ctx.setLineDash([]);
  }
  ctx.save();
  ctx.beginPath();
  ctx.rect(X(0), Y(0), g.widthIn * sc, len * sc);
  ctx.clip();
  doc.paint(ctx, ox, oy, W, H, sc);
  ctx.restore();
}

// ---------- images ----------

/** Copy any picture into a ≤1600 px canvas on white and make it the document image. */
function useImage(src: CanvasImageSource, sw: number, sh: number, mirror = false): void {
  const k = Math.min(1, 1600 / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * k));
  const h = Math.max(1, Math.round(sh * k));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#fff'; // transparent areas print as paper
  ctx.fillRect(0, 0, w, h);
  if (mirror) ctx.setTransform(-1, 0, 0, 1, w, 0);
  ctx.drawImage(src, 0, 0, w, h);
  images.upload = c as Bitmap;
  s.image.source = 'upload';
  if (s.doc.pattern !== 'sampler') s.doc.pattern = 'none';
  panel.refresh();
  onChange('doc', 'source');
}

async function loadUpload(file: File): Promise<void> {
  try {
    const bmp = await createImageBitmap(file);
    useImage(bmp, bmp.width, bmp.height);
    bmp.close();
  } catch {
    if (docNote) docNote.textContent = "That file couldn't be read as an image.";
  }
}

// ---------- webcam ----------

const cam = $('cam');
const camVideo = $<HTMLVideoElement>('camVideo');
const camMsg = $('camMsg');
const camShot = $<HTMLButtonElement>('camShot');
const camMirror = $<HTMLInputElement>('camMirror');
let camStream: MediaStream | null = null;

function stopCamera(): void {
  camStream?.getTracks().forEach(t => t.stop());
  camStream = null;
  camVideo.srcObject = null;
}

function closeCamera(): void {
  stopCamera();
  cam.hidden = true;
}

async function openCamera(): Promise<void> {
  cam.hidden = false;
  camShot.disabled = true;
  camVideo.hidden = true;
  camMsg.textContent = 'Starting the camera…';
  if (!navigator.mediaDevices?.getUserMedia) {
    camMsg.textContent = "This page can't use a camera here. Open dotmatrix.html locally in your browser (or run it with npm run dev) to take a photo.";
    return;
  }
  try {
    camStream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 960 } }, audio: false });
    if (cam.hidden) { stopCamera(); return; } // closed while waiting
    camVideo.srcObject = camStream;
    await camVideo.play();
    camVideo.hidden = false;
    camMsg.textContent = '';
    camShot.disabled = false;
  } catch (e) {
    const name = (e as DOMException).name;
    camMsg.textContent = name === 'NotAllowedError' || name === 'SecurityError'
      ? "Camera access was blocked. Allow the camera for this page in your browser, or open dotmatrix.html locally."
      : name === 'NotFoundError' || name === 'OverconstrainedError'
        ? 'No camera was found.'
        : "The camera couldn't be started. It may be in use by another app.";
  }
}

function syncMirror(): void {
  camVideo.classList.toggle('mirror', camMirror.checked);
}
camMirror.addEventListener('change', syncMirror);
syncMirror();
camShot.addEventListener('click', () => {
  if (!camVideo.videoWidth) return;
  useImage(camVideo, camVideo.videoWidth, camVideo.videoHeight, camMirror.checked);
  closeCamera();
});
$('camClose').addEventListener('click', closeCamera);
cam.addEventListener('click', e => { if (e.target === cam) closeCamera(); });
window.addEventListener('keydown', e => { if (e.key === 'Escape' && !cam.hidden) closeCamera(); });

stage.addEventListener('dragover', e => {
  e.preventDefault();
  stage.classList.add('drop');
});
stage.addEventListener('dragleave', () => stage.classList.remove('drop'));
stage.addEventListener('drop', e => {
  e.preventDefault();
  stage.classList.remove('drop');
  const f = [...(e.dataTransfer?.files ?? [])].find(x => x.type.startsWith('image/'));
  if (f) void loadUpload(f);
});

// ---------- panel ----------

const panel = new Panel($('panel'), onChange);
let timingNote: HTMLElement | null = null;
let docNote: HTMLElement | null = null;
let gainNote: HTMLElement | null = null;
let ribbonCanvas: HTMLCanvasElement | null = null;

function updateNotes(): void {
  if (timingNote) {
    const per = colPeriodMs();
    const rec = s.pins.recoveryMs;
    const tight = per < rec;
    let msg = `Column period ${per.toFixed(2)} ms, pin recovery ${rec.toFixed(2)} ms. `;
    if (!tight) msg += 'Pins can fire on every column.';
    else if (needsSplit()) msg += 'Too fast for adjacent dots, so the driver splits each band into two passes.';
    else msg += s.pins.recoveryMode === 'drop' ? 'Too fast for adjacent dots: expect dropped dots.' : 'Too fast for adjacent dots: expect weak dots.';
    timingNote.textContent = msg;
    timingNote.classList.toggle('warn', tight && !needsSplit());
  }
  if (docNote) {
    docNote.textContent = doc?.missingImage ? 'No image loaded yet. Choose a file or drop one on the paper.'
      : doc?.overflow ? 'Content runs past the bottom of the sheet and is cut off. Use continuous paper to keep going.' : '';
  }
  if (gainNote) {
    const c = dotGain();
    const g = HEADS[s.printer.model];
    gainNote.textContent = `Dot grid ${s.printer.hDpi} × ${Math.round(1 / g.pitchIn)} dpi. Each dot covers ${(c * 100).toFixed(0)}% of its cell, so a dot pattern prints darker than its dot count suggests.` +
      (s.image.dotGain ? ' The driver lightens the picture to compensate.' : ' Compensation is off.');
  }
}

interface DocPreset { id: string; label: string; text: string; pattern: Settings['doc']['pattern']; image: Settings['image']['source'] }
const DOC_PRESETS: DocPreset[] = [
  { id: 'landscape', label: 'Landscape', text: IMAGE_CAPTION, pattern: 'none', image: 'landscape' },
  { id: 'testcard', label: 'Test card', text: 'TEST CARD\nStep wedge, ramp, shaded sphere, zone plate and Siemens star.', pattern: 'none', image: 'testcard' },
  { id: 'sampler', label: 'Dither sampler', text: 'One picture through every dither the driver knows.', pattern: 'sampler', image: 'landscape' },
  { id: 'memo', label: 'Memo', text: SAMPLE_TEXT, pattern: 'none', image: 'none' },
  { id: 'charset', label: 'Character set', text: CHARSET_TEXT, pattern: 'none', image: 'none' },
  { id: 'alignment', label: 'Alignment test', text: 'BIDIRECTIONAL ALIGNMENT TEST\nVertical rules zig-zag when the two print directions disagree.', pattern: 'alignment', image: 'none' },
  { id: 'solid', label: 'Solid fill', text: 'SOLID FILL\nRibbon wear, weak pins and feed banding show up in large black areas.', pattern: 'solid', image: 'none' },
];
let docPresetSel: HTMLSelectElement | null = null;
/** Show which preset the document matches, or Custom once the text or picture has changed. */
function syncDocPreset(): void {
  if (!docPresetSel) return;
  const m = DOC_PRESETS.find(p => p.text === s.doc.text && p.pattern === s.doc.pattern && p.image === s.image.source);
  const yours = s.image.source === 'upload' && s.doc.pattern === 'none';
  const value = m ? m.id : yours ? '@yours' : 'custom';
  const opt = (v: string) => docPresetSel!.querySelector(`option[value="${v}"]`) as HTMLOptionElement | null;
  const show = (v: string, on: boolean) => { const o = opt(v); if (o) { o.hidden = !on; o.disabled = !on; } };
  show('@yours', !!images.upload);
  show('@none', s.image.source !== 'none' || s.doc.pattern !== 'none');
  const c = opt('custom');
  if (c) { c.hidden = value !== 'custom'; c.disabled = true; }
  docPresetSel.value = value;
}

function buildPanel(): void {
  panel.clear();
  const g = HEADS[s.printer.model];

  const d = panel.section('Document', true);
  const ta = el('textarea', 'doc');
  ta.id = 'docText';
  ta.rows = 9;
  ta.spellcheck = false;
  ta.value = s.doc.text;
  ta.setAttribute('aria-label', 'Text to print');
  ta.addEventListener('input', () => {
    s.doc.text = ta.value;
    onChange('doc', 'text');
  });
  // preset dropdown first: built-in pages, plus your own picture from a file or the camera
  const row = el('div', 'row row-sel');
  const lab = el('label', 'lbl', 'Content');
  lab.htmlFor = 'docPreset';
  const sel = el('select');
  sel.id = 'docPreset';
  const pages = el('optgroup');
  pages.label = 'Pages';
  for (const p of DOC_PRESETS) {
    const o = el('option', undefined, p.label);
    o.value = p.id;
    pages.append(o);
  }
  const own = el('optgroup');
  own.label = 'Picture (keeps your text)';
  for (const [v, t] of [['@yours', 'Your image'], ['@file', 'Choose image…'], ['@camera', 'Take photo…'], ['@none', 'No picture']]) {
    const o = el('option', undefined, t);
    o.value = v;
    own.append(o);
  }
  const custom = el('option', undefined, 'Custom');
  custom.value = 'custom';
  custom.disabled = true;
  sel.append(pages, own, custom);
  const fileIn = el('input');
  fileIn.type = 'file';
  fileIn.accept = 'image/*';
  fileIn.id = 'imgFile';
  fileIn.hidden = true;
  fileIn.addEventListener('change', () => { if (fileIn.files?.[0]) void loadUpload(fileIn.files[0]); fileIn.value = ''; });
  sel.addEventListener('change', () => {
    const v = sel.value;
    syncDocPreset(); // actions don't stick: show what's really loaded until they finish
    if (v === '@file') return fileIn.click();
    if (v === '@camera') return void openCamera();
    if (v === '@yours' || v === '@none') {
      s.image.source = v === '@yours' ? 'upload' : 'none';
      s.doc.pattern = 'none';
      panel.refresh();
      onChange('doc', 'source');
      return;
    }
    const p = DOC_PRESETS.find(x => x.id === v);
    if (!p) return;
    s.doc.text = p.text;
    s.doc.pattern = p.pattern;
    s.image.source = p.image;
    ta.value = p.text;
    panel.refresh();
    onChange('doc', 'text');
  });
  row.append(lab, sel, fileIn);
  d.append(row);
  docPresetSel = sel;
  syncDocPreset();
  d.select('Font', s.doc, 'font', FONTS.map(f => [f, f] as [string, string]), 'doc');
  d.slider('Size', s.doc, 'sizePt', { min: 6, max: 36, step: 0.5, unit: 'pt', digits: 1, kind: 'doc' });
  ta.style.marginTop = '8px';
  d.append(ta);
  docNote = d.note('', 'note warn');

  const im = panel.section('Dithering', true, 'pictures only');
  im.select('Method', s.image, 'dither', DITHERS);
  im.toggle('Serpentine scan (error diffusion)', s.image, 'serpentine');
  im.slider('Screen frequency', s.image, 'lpi', { min: 4, max: 60, step: 0.5, unit: 'lpi', digits: 1, hint: 'Halftone screen only. Measured on paper, not in dots.' });
  im.slider('Screen angle', s.image, 'angle', { min: 0, max: 90, step: 1, unit: '°' });
  im.toggle('Dot gain compensation', s.image, 'dotGain');
  gainNote = im.note();
  im.toggle('Treat pixels as sRGB', s.image, 'linearize');
  im.slider('Brightness', s.image, 'brightness', { min: -0.5, max: 0.5, step: 0.01 });
  im.slider('Contrast', s.image, 'contrast', { min: 0.3, max: 2.5, step: 0.01 });
  im.slider('Gamma', s.image, 'gamma', { min: 0.3, max: 3, step: 0.01, hint: 'Above 1 opens up the midtones' });

  // Printer: what the driver sends (densities, passes, thresholds)
  const p = panel.section('Printer', true, 'driver: density, passes');
  p.note(`${PRINTERS[s.printer.base].note} Pick another printer at the top; changing settings here makes it Custom.`, 'note small');
  p.select('Density', s.printer, 'hDpi', PRINTERS[s.printer.base].dpi.map(v => [v, `${v} dpi`] as [number, string]));
  p.toggle('Print in both directions', s.printer, 'bidirectional');
  p.note('How well the two directions line up depends on Flight time and Firmware compensation (Pins) and Backlash (Carriage).', 'note small');
  p.select('Adjacent dots', s.printer, 'adjacentRule', [['auto', 'Split passes when needed'], ['split', 'Always split passes'], ['none', 'Never split']]);
  timingNote = p.note();
  p.slider('Text threshold', s.printer, 'threshold', { min: 0.05, max: 0.95, step: 0.01, hint: 'For text and line art: coverage a cell needs before its pin fires' });

  // Carriage: how the head moves
  const c = panel.section('Carriage', false, 'speed, motion, belt');
  c.slider('Carriage speed', s.carriage, 'speed', { min: 2, max: 25, step: 0.5, unit: 'in/s', digits: 1, hint: 'How fast the head really moves; changes the print. Playback only changes how fast you watch it.' });
  c.slider('Return speed', s.carriage, 'slewSpeed', { min: 2, max: 40, step: 0.5, unit: 'in/s', digits: 1 });
  c.slider('Acceleration', s.carriage, 'accel', { min: 50, max: 3000, log: true, step: 10, unit: 'in/s²' });
  c.slider('Backlash', s.carriage, 'backlashMm', { min: 0, max: 0.4, step: 0.005, unit: 'mm', digits: 3, hint: 'Shifts left-to-right passes against right-to-left ones' });
  c.slider('Belt wobble', s.carriage, 'wobbleMm', { min: 0, max: 0.4, step: 0.005, unit: 'mm', digits: 3, hint: 'Oscillation after the carriage stops accelerating' });
  c.slider('Wobble frequency', s.carriage, 'wobbleHz', { min: 5, max: 300, log: true, step: 1, unit: 'Hz' });
  c.slider('Wobble damping', s.carriage, 'wobbleDamping', { min: 0.01, max: 0.9, step: 0.01 });
  c.slider('Position jitter', s.carriage, 'jitterMm', { min: 0, max: 0.15, step: 0.002, unit: 'mm', digits: 3, hint: 'Slow random drift of the whole head' });
  c.slider('Jitter frequency', s.carriage, 'jitterHz', { min: 1, max: 300, log: true, step: 1, unit: 'Hz' });

  // Pins: the wires themselves
  const pn = panel.section('Pins', false, 'size, firing, wear');
  pn.slider('Pin diameter', s.head, 'pinDiameterMm', { min: 0.1, max: 0.6, step: 0.01, unit: 'mm' });
  if (g.staggered) {
    pn.slider('Column stagger', s.head, 'staggerMm', { min: 0, max: 3, step: 0.05, unit: 'mm' });
    pn.slider('Stagger compensation error', s.head, 'fwStaggerErrorMm', { min: -0.3, max: 0.3, step: 0.005, unit: 'mm', digits: 3, hint: 'Jagged verticals when the firmware delays the second column wrongly' });
  }
  pn.slider('Flight time', s.pins, 'flightMs', { min: 0.05, max: 1, step: 0.01, unit: 'ms' });
  pn.slider('Firmware compensation', s.pins, 'fwFlightMs', { min: 0, max: 1, step: 0.01, unit: 'ms', hint: 'Flight time the firmware fires early for. A mismatch misaligns the two directions.' });
  pn.slider('Dwell (contact) time', s.pins, 'dwellMs', { min: 0.01, max: 0.6, step: 0.01, unit: 'ms' });
  pn.slider('Recovery time', s.pins, 'recoveryMs', { min: 0.1, max: 2, step: 0.01, unit: 'ms' });
  pn.select('Firing too soon', s.pins, 'recoveryMode', [['drop', 'Dot is dropped'], ['weak', 'Dot is weak']]);
  pn.slider('Impact force', s.pins, 'force', { min: 0.2, max: 2, step: 0.01 });
  pn.slider('Pin wear', s.pins, 'wear', { min: 0, max: 1, step: 0.01, hint: 'Random per pin. Worn pins strike lighter with a flatter tip.' });
  const pinOpts: [number, string][] = [[0, 'None']];
  for (let i = 1; i <= g.pins; i++) pinOpts.push([i, `Pin ${i}${i > g.pinsUsed ? ' (unused)' : ''}`]);
  pn.select('Broken pin', s.pins, 'brokenPin', pinOpts);
  const fine = pn.group('Fine variation');
  fine.slider('Force variation', s.pins, 'energyJitter', { min: 0, max: 0.4, step: 0.01, hint: 'Strike-to-strike difference in how hard a pin hits' });
  fine.slider('Timing jitter', s.pins, 'timingJitterUs', { min: 0, max: 60, step: 0.5, unit: 'µs', digits: 1, hint: 'Per-strike firing error; dots wander sideways' });
  fine.slider('Vertical jitter', s.pins, 'yJitterMm', { min: 0, max: 0.06, step: 0.001, unit: 'mm', digits: 3 });

  const f = panel.section('Paper feed', false, 'stepper, slip');
  f.slider('Feed scale error', s.feed, 'scaleErrorPct', { min: -4, max: 4, step: 0.05, unit: '%', hint: 'Over-feeding leaves light gaps between bands, under-feeding dark overlaps' });
  f.slider('Feed noise', s.feed, 'stepNoiseMm', { min: 0, max: 0.06, step: 0.001, unit: 'mm', digits: 3 });
  f.slider('Slip chance', s.feed, 'slipChance', { min: 0, max: 0.5, step: 0.01 });
  f.slider('Slip amount', s.feed, 'slipMm', { min: 0, max: 0.5, step: 0.01, unit: 'mm' });

  const r = panel.section('Ribbon', false, 'ink, wear, weave');
  ribbonCanvas = el('canvas', 'ribbon-map');
  ribbonCanvas.width = 560;
  ribbonCanvas.height = 72;
  ribbonCanvas.setAttribute('aria-label', 'Ribbon ink map');
  r.append(ribbonCanvas);
  r.note('Ink left on the whole ribbon loop. Pale bands are where pins have struck; the marker is under the head.', 'note small');
  r.slider('Loop length', s.ribbon, 'lengthIn', { min: 10, max: 800, log: true, step: 1, unit: 'in' });
  r.slider('Ink level', s.ribbon, 'ink', { min: 0.05, max: 1, step: 0.01 });
  r.slider('Transfer', s.ribbon, 'transfer', { min: 0.2, max: 2, step: 0.01 });
  r.slider('Depletion per strike', s.ribbon, 'depletion', { min: 0, max: 0.9, step: 0.01 });
  r.slider('Re-inking time', s.ribbon, 'reinkSec', { min: 0.5, max: 600, log: true, step: 0.5, unit: 's', digits: 1 });
  r.slider('Ribbon advance', s.ribbon, 'advance', { min: 0, max: 1, step: 0.01, unit: 'in/in', hint: 'Ribbon travel per inch of carriage travel' });
  r.slider('Weave pitch', s.ribbon, 'weavePitchMm', { min: 0.04, max: 0.4, step: 0.005, unit: 'mm', digits: 3, kind: 'render' });
  r.slider('Weave angle', s.ribbon, 'weaveAngle', { min: 0, max: 90, step: 1, unit: '°', kind: 'render' });
  r.slider('Weave contrast', s.ribbon, 'weaveContrast', { min: 0, max: 1, step: 0.01, kind: 'render' });
  r.slider('Fabric halo', s.ribbon, 'haloMm', { min: 0, max: 0.1, step: 0.002, unit: 'mm', digits: 3, kind: 'render', hint: 'Fabric squeezed around the pin prints a faint, speckled fringe' });

  const pi = panel.section('Paper and ink', false, 'format, ink, texture');
  pi.select('Paper format', s.paper, 'type', [['continuous', 'Continuous form'], ['letter', 'Letter'], ['a4', 'A4']], 'doc');
  pi.note('Ink and paper texture settings below update instantly, without reprinting.', 'note small');
  pi.select('Ink colour', s.paper, 'ink', [['black', 'Black'], ['violet', 'Purple-black'], ['blue', 'Blue'], ['red', 'Red']], 'render');
  pi.slider('Ink density', s.paper, 'inkDensity', { min: 0.3, max: 6, step: 0.05, kind: 'render' });
  pi.slider('Paper roughness', s.paper, 'roughness', { min: 0, max: 1, step: 0.01, kind: 'render', hint: 'Pits in the paper surface that the ribbon never reaches' });
  pi.slider('Fibre feathering', s.paper, 'featherMm', { min: 0, max: 0.2, step: 0.002, unit: 'mm', digits: 3, kind: 'render', hint: 'Ink wicking out along fibres that touch a dot' });
  pi.slider('Soft bleed radius', s.paper, 'bleedMm', { min: 0, max: 0.2, step: 0.002, unit: 'mm', digits: 3, kind: 'render' });
  pi.slider('Soft bleed amount', s.paper, 'bleed', { min: 0, max: 1, step: 0.01, kind: 'render' });
  pi.slider('Fibre texture', s.paper, 'fiber', { min: 0, max: 1, step: 0.01, kind: 'render' });
  pi.slider('Absorbency variation', s.paper, 'absorbency', { min: 0, max: 1, step: 0.01, kind: 'render' });

  const so = panel.section('Sound', false, 'press the speaker key to listen');
  so.slider('Volume', s.sound, 'volume', { min: 0, max: 1, step: 0.01, kind: 'render' });
  so.slider('Pin strikes', s.sound, 'pins', { min: 0, max: 1, step: 0.01, kind: 'render', hint: 'Every simulated impact is a click; the column rate makes the buzz' });
  so.slider('Carriage motor', s.sound, 'motor', { min: 0, max: 1, step: 0.01, kind: 'render', hint: 'Stepper pitch follows the head’s actual speed, including the ramps' });
  so.slider('Paper feed', s.sound, 'feed', { min: 0, max: 1, step: 0.01, kind: 'render' });
  so.note('Sound follows Playback and is muted at Max.', 'note small');

  const reset = el('button', 'chip reset', 'Reset all settings');
  reset.type = 'button';
  reset.addEventListener('click', () => {
    const fresh = defaultSettings(s.printer.model);
    applyPreset(fresh, s.printer.base);
    fresh.doc = s.doc;
    Object.assign(s, fresh);
    buildPanel();
    void reprint(true);
  });
  const foot = el('div', 'foot');
  panel.root.append(foot);
  foot.append(reset);
  syncTabs();
  fillPrinterPick();
  updateNotes();
}

// ---------- printer picker (title bar) ----------

const printerPick = $<HTMLSelectElement>('printerPick');
function fillPrinterPick(): void {
  printerPick.replaceChildren();
  for (const id of Object.keys(PRINTERS) as PrinterId[]) {
    const o = el('option', undefined, PRINTERS[id].name);
    o.value = id;
    printerPick.append(o);
  }
  const custom = el('option', undefined, 'Custom');
  custom.value = 'custom';
  custom.hidden = s.printer.preset !== 'custom';
  custom.disabled = true;
  printerPick.append(custom);
  printerPick.value = s.printer.preset;
}
/** Settings that came from a printer: name it while they still match, else call it Custom. */
function syncPresetName(): void {
  const before = s.printer.preset;
  s.printer.preset = matchesPreset(s, s.printer.base) ? s.printer.base : 'custom';
  if (before !== s.printer.preset || printerPick.value !== s.printer.preset) fillPrinterPick();
}
printerPick.addEventListener('change', () => {
  const id = printerPick.value as PrinterId;
  if (!(id in PRINTERS)) return;
  applyPreset(s, id);
  fillPrinterPick();
  onChange('model', 'preset');
});
fillPrinterPick();

// ---------- phone layout: settings as a bottom sheet with tabs ----------

const side = $('side');
const tabsEl = $('tabs');
const sheetToggle = $('sheetToggle');
const narrow = window.matchMedia('(max-width: 860px)');
let activeTab = 'Document';
let sheetCollapsed = false;
try {
  activeTab = localStorage.getItem('dotmatrix.tab') || activeTab;
  sheetCollapsed = localStorage.getItem('dotmatrix.sheet') === 'closed';
} catch { /* storage unavailable */ }

function sectionTitle(d: Element): string {
  return d.querySelector('.sec-t')?.textContent ?? '';
}

const appEl = document.querySelector('.app') as HTMLElement;
const sheetbar = side.querySelector('.sheetbar') as HTMLElement;
/** Tell the CSS how tall the tab bar is and how much of the sheet is showing (the playback bar sits above it). */
function measureSheet(): void {
  const phone = narrow.matches;
  const bar = sheetbar.offsetHeight;
  side.style.setProperty('--bar-h', `${bar}px`);
  appEl.style.setProperty('--sheet-vis', phone ? `${sheetCollapsed ? bar : side.offsetHeight}px` : '0px');
}
new ResizeObserver(measureSheet).observe(side);

function setCollapsed(on: boolean): void {
  sheetCollapsed = on;
  const phone = narrow.matches;
  side.classList.toggle('collapsed', phone && on);
  measureSheet();
  sheetToggle.setAttribute('aria-expanded', String(!(phone && on)));
  sheetToggle.title = phone && on ? 'Show settings' : 'Hide settings';
  try { localStorage.setItem('dotmatrix.sheet', on ? 'closed' : 'open'); } catch { /* storage unavailable */ }
}

/** Rebuild the tab bar from the panel's sections and show the active one (phones only). */
function syncTabs(): void {
  const secs = [...panel.root.querySelectorAll('details.sec')];
  const phone = narrow.matches;
  if (!secs.some(d => sectionTitle(d) === activeTab)) activeTab = sectionTitle(secs[0] ?? document.body) || 'Document';
  panel.persist = !phone;
  tabsEl.replaceChildren();
  for (const d of secs) {
    const title = sectionTitle(d);
    const on = title === activeTab;
    if (phone) {
      d.setAttribute('open', '');
      d.classList.toggle('tab-active', on);
    } else d.classList.remove('tab-active');
    const t = el('button', 'tab', title);
    t.type = 'button';
    t.setAttribute('role', 'tab');
    t.setAttribute('aria-selected', String(on));
    t.addEventListener('click', () => {
      const again = title === activeTab && !sheetCollapsed;
      activeTab = title;
      try { localStorage.setItem('dotmatrix.tab', title); } catch { /* storage unavailable */ }
      if (sheetCollapsed) setCollapsed(false);
      else if (again) return;
      panel.root.scrollTop = 0;
      syncTabs();
      tabsEl.querySelector('[aria-selected=true]')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    });
    tabsEl.append(t);
  }
  setCollapsed(sheetCollapsed);
}

sheetToggle.addEventListener('click', () => setCollapsed(!sheetCollapsed));
narrow.addEventListener('change', () => {
  // leaving the phone layout restores the desktop sections' own open/closed states
  if (!narrow.matches) {
    panel.persist = true;
    buildPanel();
  } else syncTabs();
});

function drawRibbon(): void {
  const cv = ribbonCanvas;
  if (!cv || !sim || !cv.isConnected || !(cv.closest('details') as HTMLDetailsElement | null)?.open) return;
  const ctx = cv.getContext('2d')!;
  const rb = sim.ribbon;
  const W = cv.width;
  const H = cv.height;
  const img = ctx.createImageData(W, H);
  const cap = Math.max(0.01, simSettings.ribbon.ink);
  for (let y = 0; y < H; y++) {
    const iv = Math.min(rb.nv - 1, Math.floor((y / H) * rb.nv));
    for (let x = 0; x < W; x++) {
      const u0 = Math.floor((x / W) * rb.nu);
      const u1 = Math.max(u0 + 1, Math.floor(((x + 1) / W) * rb.nu));
      let m = 1;
      const step = Math.max(1, Math.floor((u1 - u0) / 6));
      for (let u = u0; u < u1; u += step) m = Math.min(m, rb.peek(u, iv, sim.time) / cap);
      const k = (y * W + x) * 4;
      const v = 40 + (1 - m) * 200; // full ribbon = dark
      img.data[k] = v * 0.92;
      img.data[k + 1] = v * 0.9;
      img.data[k + 2] = v;
      img.data[k + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const u = ((sim.ribbonU % rb.lengthIn) + rb.lengthIn) % rb.lengthIn;
  ctx.fillStyle = accent;
  ctx.fillRect((u / rb.lengthIn) * W - 1, 0, 3, H);
}

// ---------- status ----------

const fmt = new Intl.NumberFormat('en-US');
function updateStatus(): void {
  if (!sim) return;
  const st = sim.stats;
  const g = HEADS[simSettings.printer.model];
  const prog = doc ? Math.min(100, Math.max(0, ((sim.head().y - doc.contentTop + g.pitchIn) / Math.max(0.01, doc.contentBottom - doc.contentTop)) * 100)) : 0;
  const t = sim.time;
  $('tpTime').textContent = t < 60 ? `${t.toFixed(t < 10 ? 3 : 1)} s` : `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;
  const pct = sim.done ? 100 : prog;
  $('tpPct').textContent = `${pct.toFixed(0)}%`;
  $('tpFill').style.width = `${pct}%`;
  $('tpPass').textContent = `Pass ${fmt.format(st.passes)}`;
  $('tpDots').textContent = fmt.format(st.impacts);
  const dropped = st.dropped + st.broken;
  $('tpDrop').textContent = fmt.format(dropped);
  $('tpDropWrap').hidden = dropped === 0; // only worth showing when dots are being lost
  $('stZoom').textContent = view.scale >= 96 * 10 ? `${(view.scale / 96).toFixed(0)}×` : `${(view.scale / 96).toFixed(2)}×`;
}

// ---------- sound ----------

const sound = new PrinterSound({ ...s.sound });
sound.setPrinter(PRINTERS[s.printer.base].sound);
const SOUND_KEY = 'dotmatrix.sound';
const tpSound = $('tpSound');
const ICON_SPK_ON = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 7.5h3l4-3.5v12l-4-3.5H3z"/><path d="M13 7.3a4 4 0 0 1 0 5.4M15.3 5a7.2 7.2 0 0 1 0 10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" fill="none"/></svg>';
const ICON_SPK_OFF = tpSound.innerHTML;

function showSound(on: boolean): void {
  tpSound.setAttribute('aria-pressed', String(on));
  tpSound.innerHTML = on ? ICON_SPK_ON : ICON_SPK_OFF;
  tpSound.title = on ? 'Sound on: press to mute' : 'Sound off: press to hear the printer';
}

async function setSound(on: boolean): Promise<void> {
  if (on) on = await sound.enable();
  else sound.disable();
  showSound(on);
  try { localStorage.setItem(SOUND_KEY, on ? '1' : '0'); } catch { /* storage unavailable */ }
}
tpSound.addEventListener('click', () => void setSound(!sound.enabled));

// if sound was on last time, turn it back on at the first interaction (browsers need a gesture)
let wantSound = false;
try { wantSound = localStorage.getItem(SOUND_KEY) === '1'; } catch { /* storage unavailable */ }
if (wantSound) {
  const wake = (e: Event) => {
    if (e.target instanceof Element && e.target.closest('#tpSound')) return;
    window.removeEventListener('pointerdown', wake, true);
    window.removeEventListener('keydown', wake, true);
    if (!sound.enabled) void setSound(true);
  };
  window.addEventListener('pointerdown', wake, true);
  window.addEventListener('keydown', wake, true);
}

interface SliceStart { t: number; x: number; y: number }
function sliceStart(sm: PrinterSim): SliceStart {
  const h = sm.head();
  return { t: sm.time, x: h.x, y: h.y };
}

/** Hand the sim time just run (and its impacts) to the sound engine. */
function pushSound(sm: PrinterSim, b: SliceStart, wall: number): void {
  const log = sm.audioLog;
  if (!log) return;
  if (sound.enabled && sm.time > b.t && wall > 0) {
    const h = sm.head();
    sound.push({
      t0: b.t, t1: sm.time, events: log,
      carriageIn: Math.abs(h.x - b.x), feedIn: Math.max(0, h.y - b.y),
      wall, speed: (sm.time - b.t) / wall,
    });
  }
  log.length = 0;
}

// ---------- main loop ----------

/** time spent per part of the frame (debug, readable via window.dm.perf) */
const perf = { sim: 0, draw: 0 };
let last = performance.now();
let lastStatus = 0;
let lastRibbon = 0;
let lastTheme = 0;
function frame(now: number): void {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  if (sim && running && !sim.done) {
    const before = sliceStart(sim);
    // at Max (and Finish) spend more of each frame simulating, fewer frames go on overhead
    const deadline = performance.now() + (maxSpeed || finishing ? 30 : 12);
    const tSim = performance.now();
    if (maxSpeed || finishing) {
      while (!sim.done && performance.now() < deadline) sim.advanceTo(sim.time + 0.05, deadline);
    } else {
      sim.advanceTo(sim.time + dt * speed, deadline);
    }
    perf.sim += performance.now() - tSim;
    // the sound plays the slice of sim time just run, at the playback speed (muted at Max)
    if (maxSpeed || finishing) sim.audioLog && (sim.audioLog.length = 0);
    else pushSound(sim, before, (sim.time - before.t) / speed);
    if (sim.done) {
      running = false;
      finishing = false;
      updateTransport();
    }
  }
  if (now - lastTheme > 1000) {
    lastTheme = now;
    readTheme();
  }
  const tDraw = performance.now();
  if (renderer) renderer.frame(store, view, renderParams());
  perf.draw += performance.now() - tDraw;
  drawOriginal();
  if (now - lastStatus > 100) {
    lastStatus = now;
    updateStatus();
  }
  if (now - lastRibbon > 500) {
    lastRibbon = now;
    drawRibbon();
  }
  requestAnimationFrame(frame);
}

// small hook for debugging from the console
(window as unknown as { dm: unknown }).dm = {
  view,
  settings: s,
  store,
  get sim() { return sim; },
  perf,
  finish: () => { finishing = true; running = true; },
  reprint: (rebuild = true) => reprint(rebuild),
  change: onChange,
};

buildPanel();
readTheme();
fitWidth(false); // fit straight away; refit once the document (and its paper size) is ready
void reprint(true).then(() => { if (!zoomed) fitWidth(false); });
requestAnimationFrame(frame);
