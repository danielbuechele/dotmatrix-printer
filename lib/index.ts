// dotmatrix-printer: a physical simulation of an impact dot matrix printer.
//
//   RasterSource ──▶ drive() ──commands──▶ PrinterSim ──impacts──▶ Renderer (WebGL2)
//
// Use createJob(source, settings) for the command stream, feed it to a
// PrinterSim with an ImpactStore, and draw the store with a Renderer.

export * from './config';
export * from './source';
export * from './job';
export * from './driver/driver';
export * from './driver/dither';
export * from './printer/printer';
export * from './printer/impacts';
export * from './printer/ribbon';
export * from './printer/motion';
export * from './render/renderer';
export * from './sim/rng';
