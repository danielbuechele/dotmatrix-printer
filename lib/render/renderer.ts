// WebGL2 paper renderer. Impacts are drawn as instanced quads whose fragment
// shader computes analytic coverage; ink mass is summed additively into a
// float target (RGBA = C, M, Y, K). A composite pass applies bleed, ink
// saturation, paper fibres and colour. Any region can be re-rendered at any
// zoom from the impact list, so there is no fixed page resolution.

import { ImpactStore, IMPACT_FLOATS, CHUNK } from '../printer/impacts';
import { PaperGeometry } from '../config';
import { DOT_VS, DOT_FS, FULL_VS, BLUR_FS, COMP_FS } from './shaders';

export interface View {
  cx: number; // paper inch at the centre of the canvas
  cy: number;
  scale: number; // CSS px per inch
}

export interface RenderParams {
  inkDensity: number;
  bleedIn: number;
  bleed: number;
  fiber: number;
  absorbency: number;
  weavePitchIn: number;
  weaveAngleRad: number;
  weaveContrast: number;
  roughness: number; // paper surface roughness, 0..1
  featherIn: number; // how far ink wicks along fibres
  haloIn: number; // fabric pressure halo around the pin
  ink: [number, number, number];
  paperColor: [number, number, number];
  bg: [number, number, number];
  paper: PaperGeometry;
}

interface Target {
  tex: WebGLTexture;
  fb: WebGLFramebuffer;
  tex2?: WebGLTexture; // second attachment (covered area) on the accumulation target
}

function compile(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const mk = (type: number, src: string) => {
    const sh = gl.createShader(type)!;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh) || 'shader error');
    return sh;
  };
  const p = gl.createProgram()!;
  gl.attachShader(p, mk(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) || 'link error');
  return p;
}

export class Renderer {
  readonly gl: WebGL2RenderingContext;
  W = 0; // device px
  H = 0;
  dpr = 1;
  private dotProg: WebGLProgram;
  private blurProg: WebGLProgram;
  private compProg: WebGLProgram;
  private vao: WebGLVertexArrayObject;
  private instBuf: WebGLBuffer;
  private instCap = 0;
  private uploaded = 0;
  private drawn = 0;
  private generation = -1;
  private accum!: Target;
  private blurA?: Target;
  private blurB?: Target;
  private blurC1?: Target;
  private blurC2?: Target;
  private lastView = '';
  private u = new Map<string, WebGLUniformLocation | null>();
  private dirty = true;

  constructor(readonly canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, premultipliedAlpha: false });
    if (!gl) throw new Error('WebGL2 is not available in this browser.');
    if (!gl.getExtension('EXT_color_buffer_float') && !gl.getExtension('EXT_color_buffer_half_float')) {
      throw new Error('Float render targets are not supported on this GPU.');
    }
    this.gl = gl;
    this.dotProg = compile(gl, DOT_VS, DOT_FS);
    this.blurProg = compile(gl, FULL_VS, BLUR_FS);
    this.compProg = compile(gl, FULL_VS, COMP_FS);
    this.vao = gl.createVertexArray()!;
    gl.bindVertexArray(this.vao);
    const quad = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.instBuf = gl.createBuffer()!;
    for (let i = 1; i <= 3; i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribDivisor(i, 1);
    }
    gl.bindVertexArray(null);
  }

  private loc(p: WebGLProgram, name: string): WebGLUniformLocation | null {
    const key = name + (p === this.dotProg ? 'd' : p === this.blurProg ? 'b' : 'c');
    if (!this.u.has(key)) this.u.set(key, this.gl.getUniformLocation(p, name));
    return this.u.get(key)!;
  }

  private makeTex(): WebGLTexture {
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, this.W, this.H, 0, gl.RGBA, gl.HALF_FLOAT, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  private makeTarget(two = false): Target {
    const gl = this.gl;
    const tex = this.makeTex();
    const fb = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    let tex2: WebGLTexture | undefined;
    if (two) {
      tex2 = this.makeTex();
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, tex2, 0);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    }
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Float framebuffer incomplete');
    return { tex, fb, tex2 };
  }

  private freeTarget(t?: Target): void {
    if (!t) return;
    this.gl.deleteTexture(t.tex);
    if (t.tex2) this.gl.deleteTexture(t.tex2);
    this.gl.deleteFramebuffer(t.fb);
  }

  private resize(): void {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
    const h = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
    if (w === this.W && h === this.H && dpr === this.dpr) return;
    this.W = w;
    this.H = h;
    this.dpr = dpr;
    this.canvas.width = w;
    this.canvas.height = h;
    this.freeTarget(this.accum);
    this.freeTarget(this.blurA);
    this.freeTarget(this.blurB);
    this.freeTarget(this.blurC1);
    this.freeTarget(this.blurC2);
    this.accum = this.makeTarget(true);
    // blur targets are allocated lazily, only when bleed is on
    this.blurA = this.blurB = this.blurC1 = this.blurC2 = undefined;
    this.dirty = true;
  }

  /** Force a full re-accumulation (e.g. after a context-affecting change). */
  invalidate(): void {
    this.dirty = true;
  }

  private upload(store: ImpactStore): void {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instBuf);
    const bytes = IMPACT_FLOATS * 4;
    if (store.count > this.instCap) {
      this.instCap = Math.max(65536, this.instCap * 2, store.count);
      gl.bufferData(gl.ARRAY_BUFFER, this.instCap * bytes, gl.DYNAMIC_DRAW);
      this.uploaded = 0;
    }
    if (store.count > this.uploaded) {
      gl.bufferSubData(gl.ARRAY_BUFFER, this.uploaded * bytes, store.data, this.uploaded * IMPACT_FLOATS, (store.count - this.uploaded) * IMPACT_FLOATS);
      this.uploaded = store.count;
    }
  }

  origin(v: View): [number, number] {
    const s = v.scale * this.dpr;
    return [v.cx - this.W / 2 / s, v.cy - this.H / 2 / s];
  }

  private drawDots(from: number, to: number, v: View, p: RenderParams): void {
    if (to <= from) return;
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.accum.fb);
    gl.viewport(0, 0, this.W, this.H);
    gl.useProgram(this.dotProg);
    const [ox, oy] = this.origin(v);
    gl.uniform2f(this.loc(this.dotProg, 'uOrigin'), ox, oy);
    gl.uniform1f(this.loc(this.dotProg, 'uScale'), v.scale * this.dpr);
    gl.uniform2f(this.loc(this.dotProg, 'uRes'), this.W, this.H);
    gl.uniform3f(this.loc(this.dotProg, 'uWeave'), p.weavePitchIn, p.weaveAngleRad, p.weaveContrast);
    gl.uniform1f(this.loc(this.dotProg, 'uK'), p.inkDensity);
    gl.uniform4f(this.loc(this.dotProg, 'uDetail'), p.roughness, p.featherIn, p.haloIn, 0);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instBuf);
    const stride = IMPACT_FLOATS * 4;
    const base = from * stride;
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, stride, base);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, stride, base + 16);
    gl.vertexAttribPointer(3, 4, gl.FLOAT, false, stride, base + 32);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, to - from);
    gl.disable(gl.BLEND);
    gl.bindVertexArray(null);
  }

  /** Full redraw: only chunks whose bounds touch the view. */
  private drawVisible(store: ImpactStore, v: View, p: RenderParams): void {
    const [ox, oy] = this.origin(v);
    const s = v.scale * this.dpr;
    const x1 = ox + this.W / s;
    const y1 = oy + this.H / s;
    const m = 0.02;
    const b = store.bounds;
    const chunks = Math.ceil(store.count / CHUNK);
    let runStart = -1;
    for (let c = 0; c <= chunks; c++) {
      const vis = c < chunks && b[c * 4] < x1 + m && b[c * 4 + 2] > ox - m && b[c * 4 + 1] < y1 + m && b[c * 4 + 3] > oy - m;
      if (vis && runStart < 0) runStart = c;
      if (!vis && runStart >= 0) {
        this.drawDots(runStart * CHUNK, Math.min(store.count, c * CHUNK), v, p);
        runStart = -1;
      }
    }
  }

  private blur(src: WebGLTexture, dst: Target, dx: number, dy: number, sigma: number): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fb);
    gl.viewport(0, 0, this.W, this.H);
    gl.useProgram(this.blurProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, src);
    gl.uniform1i(this.loc(this.blurProg, 'uTex'), 0);
    gl.uniform2f(this.loc(this.blurProg, 'uDir'), dx / this.W, dy / this.H);
    gl.uniform1f(this.loc(this.blurProg, 'uSigma'), sigma);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  frame(store: ImpactStore, v: View, p: RenderParams): void {
    const gl = this.gl;
    this.resize();
    if (store.generation !== this.generation) {
      this.generation = store.generation;
      this.uploaded = 0;
      this.drawn = 0;
      this.dirty = true;
    }
    const vk = `${v.cx.toFixed(6)},${v.cy.toFixed(6)},${v.scale.toFixed(4)},${p.weavePitchIn},${p.weaveAngleRad},${p.weaveContrast},${p.inkDensity},${p.roughness},${p.featherIn},${p.haloIn}`;
    if (vk !== this.lastView) {
      this.lastView = vk;
      this.dirty = true;
    }
    this.upload(store);
    if (this.dirty) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.accum.fb);
      gl.viewport(0, 0, this.W, this.H);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      this.drawn = 0;
      this.dirty = false;
    }
    if (this.drawn === 0 && store.count > 0) this.drawVisible(store, v, p);
    else this.drawDots(this.drawn, store.count, v, p);
    this.drawn = store.count;

    const sigma = p.bleedIn * v.scale * this.dpr;
    let blurD = this.accum.tex;
    let blurC = this.accum.tex2!;
    const bleeding = sigma >= 0.35 && p.bleed > 0;
    if (bleeding) {
      this.blurA ??= this.makeTarget();
      this.blurB ??= this.makeTarget();
      this.blurC1 ??= this.makeTarget();
      this.blurC2 ??= this.makeTarget();
      this.blur(this.accum.tex, this.blurA!, 1, 0, sigma);
      this.blur(this.blurA!.tex, this.blurB!, 0, 1, sigma);
      this.blur(this.accum.tex2!, this.blurC1!, 1, 0, sigma);
      this.blur(this.blurC1!.tex, this.blurC2!, 0, 1, sigma);
      blurD = this.blurB!.tex;
      blurC = this.blurC2!.tex;
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.W, this.H);
    gl.useProgram(this.compProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.accum.tex);
    gl.uniform1i(this.loc(this.compProg, 'uAccum'), 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, blurD);
    gl.uniform1i(this.loc(this.compProg, 'uBlur'), 1);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.accum.tex2!);
    gl.uniform1i(this.loc(this.compProg, 'uCov'), 2);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, blurC);
    gl.uniform1i(this.loc(this.compProg, 'uBlurC'), 3);
    const [ox, oy] = this.origin(v);
    const c = this.compProg;
    gl.uniform1f(this.loc(c, 'uBleed'), bleeding ? p.bleed : 0);
    gl.uniform2f(this.loc(c, 'uOrigin'), ox, oy);
    gl.uniform1f(this.loc(c, 'uScale'), v.scale * this.dpr);
    gl.uniform2f(this.loc(c, 'uRes'), this.W, this.H);
    gl.uniform3fv(this.loc(c, 'uPaper'), p.paperColor);
    gl.uniform3fv(this.loc(c, 'uInk'), p.ink);
    gl.uniform3fv(this.loc(c, 'uBg'), p.bg);
    gl.uniform1f(this.loc(c, 'uFiber'), p.fiber);
    gl.uniform1f(this.loc(c, 'uAbsorb'), p.absorbency);
    const g = p.paper;
    gl.uniform4f(this.loc(c, 'uRect'), 0, 0, g.widthIn, g.sheets * g.sheetIn);
    gl.uniform3f(this.loc(c, 'uTractor'), g.stripIn, g.sheetIn, g.tractor ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
