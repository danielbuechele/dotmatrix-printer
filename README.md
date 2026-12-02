# Dot matrix printer simulation

A physical simulation of an impact dot matrix printer, rendered with WebGL2.
The printed look is never drawn directly: it comes from pins striking a
moving ribbon onto paper.

## Run

- `npm install && npm run dev` (Vite), or
- open `dist/dotmatrix.html` directly (a single-file build, no server needed).

`npm run bundle` rebuilds `dist/` with `tsc` plus the small inliner in `build.mjs`.
`npx tsx test/sim.test.ts` runs the headless driver and printer checks.

## Publish on GitHub Pages

The repository includes `.github/workflows/pages.yml`, which publishes the single-file build `dist/dotmatrix.html` as the site's `index.html` on every push to `main`.

1. Create a repository on GitHub and push this project to its `main` branch.
2. In the repository, open **Settings → Pages** and set **Source** to **GitHub Actions** (one time).
3. The site appears at `https://<user>.github.io/<repo>/` after the workflow finishes.

Links to the site show a preview card on X/Twitter, Slack, iMessage, LinkedIn and others. The card image `social.png` (1200 × 630) is itself printed by the simulation: `npx tsx tools/og-image.ts` draws the card, runs it through the real driver and printer, and rasterises the dots (it needs `sharp`). The workflow fills in the site's address in the preview tags.

After changing the source, run `npm run bundle` to rebuild `dist/dotmatrix.html`, then commit and push. Because GitHub Pages is served over HTTPS, the webcam ("Take photo…") works there.

## Pipeline

```
SourceDocument ──render strips──▶ Driver ──commands──▶ PrinterSim ──impacts──▶ Renderer
(draw items in inches)    (sample, threshold,   (firmware, carriage,   (WebGL2 accumulate
                           bands, pass split)    pins, feed, ribbon)    + composite)
```

| File | Role |
|---|---|
| `src/config.ts` | All parameters, head geometry (9/24-pin), paper sizes, presets |
| `src/source/document.ts` | Text, images and test patterns on layers; `render(x, y, w, h, dpi, layer)` paints a strip into a hidden canvas |
| `src/source/images.ts` | Procedural landscape and test card (step wedge, ramp, sphere, zone plate, Siemens star) |
| `src/driver/driver.ts` | Samples strips on the printer's dot grid; thresholds line art, tone-maps and dithers pictures; emits `mode / ribbon / feed / band / end` |
| `src/driver/dither.ts` | Threshold, random, Bayer 2/4/8, void-and-cluster blue noise, clustered-dot halftone screen, Floyd–Steinberg, Atkinson, Jarvis–Judice–Ninke, Stucki, Sierra Lite |
| `src/printer/printer.ts` | Event timeline on a simulated clock: carriage moves, belt wobble, backlash, flight-time compensation, pin recovery, wear, feed error |
| `src/printer/ribbon.ts` | 2D ink map of the ribbon loop with depletion and re-inking |
| `src/printer/impacts.ts` | Impact records (x, y, radius, ink mass, smear, ribbon uv, plane, flatness) plus culling bounds |
| `src/render/renderer.ts`, `shaders.ts` | Instanced analytic dots summed into an RGBA16F target (C, M, Y, K), bleed blur, paper and ink composite |
| `src/main.ts`, `src/ui/panel.ts` | Transport, speed slider, view controls, settings panel |

## Things to know

- **Deterministic.** The same document, settings and seed give the same impacts at any playback speed.
- **Physics vs render settings.** Changing physics settings reprints. Changing paper and ink settings only re-composites, so it updates instantly.
- **Original.** The Original key at the top right shows the source document the driver samples, in full colour at the same zoom and position. It latches with its lamp lit until you press it again. Hold O to peek at it until you let go.
- **Webcam.** "Take photo…" in the Document section captures a frame (mirrored by default) as the page image. Browsers only allow the camera in a secure or local context, so it works with `npm run dev` or the local `dist/dotmatrix.html`, not inside the published claude.ai page, where it says so.
- **Any zoom.** Impacts are stored rather than baked into pixels, so every zoom level is re-rendered from the impact list.
- **Debugging.** `window.dm` exposes `view`, `settings`, `store`, `sim`, `finish()`, `reprint()` and `change(kind, key)` in the browser console.

## Printer presets

The printer dropdown in the title bar loads a whole printer at once (the Apple ImageWriter II is the default): its head, graphics densities, speed, acceleration, pin timing and wear, ribbon ink, and sound character (carriage and feed steps per inch, click pitch). Everything can still be changed afterwards. Once any of those settings differs from the printer's own, the dropdown shows **Custom**, and it switches back to the printer's name if the values match again. The presets are defined in `PRINTERS` in `src/config.ts`.

| Preset | Head | Densities (dpi) |
|---|---|---|
| Epson FX-80 | 9-pin, 0.34 mm | 60 / 120 / 240 |
| Apple ImageWriter II | 9-pin | 72, 80, 96, 107, 120, 136, 144, 160 |
| Okidata Microline 320 | 9-pin, 0.34 mm | 72 / 144 / 288 |
| Epson LQ-500 | 24-pin | 90 / 180 / 360 |
| Panasonic KX-P1124 | 24-pin | 90 / 180 / 360 |

Pin count, wire size, densities and rated speed follow published specs. Flight time, recovery time and acceleration aren't published, so those are estimates, and each preset is modelled on its printer rather than a measured replica. The simulator prints everything as graphics through its own driver; it doesn't emulate each printer's built-in fonts or command language.

## Images and dithering

- The document keeps text and line art on a `line` layer and each picture on an `image:<dither>` layer. The driver renders the layers separately, so text stays crisp while pictures are dithered, the way an object-aware driver works.
- **Tone pipeline, per dot cell:**
  1. brightness, contrast and gamma;
  2. sRGB to reflectance (optional);
  3. dot-gain compensation;
  4. dithering.

  For dot gain, the driver works out how much of its cell a nominal dot covers (153% for the default 9-pin head at 120 dpi). It then inverts `coverage(f) = (1 − e^(−c·f)) / (1 − e^(−c))`, so the picture isn't printed too dark.
- **Dithering runs on the printer's real dot grid,** which is not square (120 × 72 dpi for 9-pin). Error diffusion carries its leftover error from one band into the next, so band seams don't show. The halftone screen is defined in lines per inch on paper rather than in dots.
- **Tone holds at every zoom.** The renderer accumulates two sums per pixel: covered area and optical depth. The composite turns them into ink density and mixes in linear light. A zoomed-out page therefore has the same tone as its zoomed-in dots.

## How a dot is drawn

When a dot is at least about 4 px across, the dot shader switches from an ink-conserving soft disc to a contact model. It fades between the two as you zoom.

- **Tip outline:** each pin has its own seeded tip. It's slightly oval, and worn pins also get a flat on one side.
- **Pressure under the tip:** a fresh flat pin loads its rim (flat-punch contact). As it wears it shifts to a Hertz-like dome that loads the centre.
- **Ribbon fabric:** a plain weave of rounded threads, each a bundle of filaments. The thread on top at a crossing presses hardest and carries the most ink. Fabric squeezed around the pin adds a short pressure halo.
- **Paper surface:** a fibre network. Each ~0.1 mm cell seeds short, slightly bent fibres 20–45 µm wide, mostly running along the sheet. Ink transfers where pressure beats the local surface depth, so fibre tops ink first and valleys need more pressure. That gives ragged edges that follow the fibres, mottled interiors and small voids.
- **Wicking:** ink creeps a short way along raised fibres it touches.
- **Paper relief:** when zoomed in, the same fibre network lightly shades the bare paper.

The paper noise is computed so that every dot sees the same paper at the same spot, even far down a long page.

## Sound

Press the speaker key at the top right of the paper to hear the printer. The sound is synthesised from the simulation in `src/audio/sound.ts`; no samples are used.

- **Pin strikes:** every impact the printer emits becomes a short click, built from damped resonances of the platen, head body and armature plus a contact transient, and scaled by impact energy. The column rate (about 1.2 kHz at 120 dpi and 10 in/s) turns runs of clicks into the familiar buzz. Dense areas sound loud, text sounds thin, and blank stretches are silent.
- **Carriage motor:** a stepper whine whose pitch is the head's real speed × 120 steps/in, with belt rumble, so you hear the ramps at each end of a line and the faster return.
- **Paper feed:** the feed stepper's ratchet at 216 steps/in during line feeds.
- **Speed:** each frame's slice of simulated time is rendered into audio lasting the wall-clock time it represents. Slower playback spreads the clicks out and lowers the buzz, while each click keeps its real timbre. It's muted at Max.
- **Checking:** `npx tsx test/sound.check.ts` renders offline and checks that the buzz pitch equals the column rate × speed.

## Extension points

- **CMYK:** have the driver emit a `ribbon` command per plane and bands with `plane` 0–2. The printer already tags impacts with a plane, the accumulation target already has C/M/Y channels, and the composite already mixes them subtractively.
