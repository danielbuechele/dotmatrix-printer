// GLSL for the three passes: dot accumulation, bleed blur, composite.

// Precision-safe value noise in paper space. Positions are split into an
// anchor (a multiple of 1/4 in) and a small local offset; with frequencies
// divisible by 4 the anchor contributes an exact integer lattice offset, so
// the noise is identical for every dot that samples the same paper point,
// even far down a long page at fibre-scale frequencies.
const PAPER_NOISE = `
uint ihash(ivec2 c, uint s) {
  uvec2 u = uvec2(c);
  uint h = u.x * 0x8da6b343u ^ u.y * 0xd8163841u ^ s * 0xcb1ab31fu;
  h ^= h >> 13; h *= 0x5bd1e995u; h ^= h >> 15;
  return h;
}
float h01(ivec2 c, uint s) { return float(ihash(c, s) & 0xffffffu) / 16777215.0; }
float pnoise(vec2 anchor, vec2 loc, vec2 freq, uint s) {
  vec2 q = loc * freq;
  vec2 fq = floor(q);
  ivec2 c = ivec2(fq) + ivec2(round(anchor * freq));
  vec2 f = q - fq;
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = h01(c, s), b = h01(c + ivec2(1, 0), s);
  float cc = h01(c + ivec2(0, 1), s), d = h01(c + ivec2(1, 1), s);
  return mix(mix(a, b, u.x), mix(cc, d, u.x), u.y);
}
// Paper as a fibre network: each 1/256 in cell (~0.1 mm) seeds two short,
// slightly bent cellulose fibres (20–45 µm wide) at random angles, biased to
// run along the sheet. Returns the height of the paper surface, 0..1.
float bits(uint h, uint sh) { return float((h >> sh) & 255u) / 255.0; }
float fibres(vec2 anchor, vec2 loc) {
  const float N = 256.0;
  vec2 q = loc * N;
  vec2 cq = floor(q);
  ivec2 base = ivec2(cq) + ivec2(round(anchor * N));
  vec2 f = q - cq;
  float top = 0.0;
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      ivec2 c = base + ivec2(i, j);
      for (uint k = 0u; k < 2u; k++) {
        uint h1 = ihash(c, 31u + k * 2u);
        uint h2 = ihash(c, 32u + k * 2u);
        vec2 ctr = vec2(float(i), float(j)) + vec2(bits(h1, 0u), bits(h1, 8u));
        float th = 1.5708 + (bits(h1, 16u) - 0.5) * 2.4;
        vec2 dir = vec2(cos(th), sin(th));
        float hl = 0.7 + 0.7 * bits(h1, 24u);
        float w = 0.1 + 0.12 * bits(h2, 0u);
        float bend = (bits(h2, 8u) - 0.5) * 0.7;
        vec2 r = f - ctr;
        float t = dot(r, dir);
        float n = dot(r, vec2(-dir.y, dir.x)) - bend * t * t;
        float tt = min(abs(t) / hl, 1.0);
        float prof = sqrt(max(0.0, 1.0 - (n * n) / (w * w))) * (1.0 - tt * tt * tt);
        top = max(top, prof * (0.55 + 0.45 * bits(h2, 16u)));
      }
    }
  }
  // fines and filler between the fibres
  float fill = 0.18 + 0.22 * pnoise(anchor, loc, vec2(1024.0), 3u);
  return max(fill, top);
}
`;

export const DOT_VS = `#version 300 es
layout(location=0) in vec2 aCorner;
layout(location=1) in vec4 aA; // x, y, radius, mass
layout(location=2) in vec4 aB; // smearX, smearY, ribbonU, ribbonV
layout(location=3) in vec4 aC; // plane, wear, pin, energy
uniform vec2 uOrigin;
uniform float uScale;
uniform vec2 uRes;
uniform vec4 uDetail; // paper roughness, feather length (in), ribbon halo (in), -
out vec2 vLocal;
flat out vec4 vA;
flat out vec4 vB;
flat out vec4 vC;
flat out float vNorm;
flat out float vW;
void main() {
  float px = 1.0 / uScale;
  float R = aA.z;
  float w = max(0.08 * R, 0.85 * px); // prefilter: keeps dot rows from beating against screen pixels
  // room for an oval tip, fibre hairlines and the fabric halo
  float pad = max(w, 0.16 * R + uDetail.y + 3.0 * uDetail.z);
  vec2 hs = abs(aB.xy) * 0.5 + vec2(R + pad + px);
  vec2 local = aCorner * hs;
  vec2 dev = (aA.xy + local - uOrigin) * uScale;
  vec2 clip = dev / uRes * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  // Ink conservation for the far-zoom blob (linear soft edge, half-width w):
  // it must carry the same total ink as the true dot.
  float PI = 3.14159265;
  float L = R + w;
  float smear = length(aB.xy);
  float total = (R >= w ? PI * (R * R + w * w / 3.0) : PI * L * L * L / (6.0 * w)) + 2.0 * R * smear;
  vNorm = (PI * R * R + 2.0 * R * smear) / total;
  vW = w;
  vLocal = local;
  vA = aA; vB = aB; vC = aC;
}`;

export const DOT_FS = `#version 300 es
precision highp float;
precision highp int;
in vec2 vLocal;
flat in vec4 vA;
flat in vec4 vB;
flat in vec4 vC;
flat in float vNorm;
flat in float vW;
uniform float uScale;
uniform vec3 uWeave; // pitch (in), angle (rad), contrast
uniform float uK; // ink density
uniform vec4 uDetail; // paper roughness, feather length (in), ribbon halo (in), -
layout(location = 0) out vec4 oD; // optical depth × covered area, per plane
layout(location = 1) out vec4 oC; // covered area, per plane
${PAPER_NOISE}

float pinHash(float pin, float salt) { return fract(sin(pin * 12.9898 + salt * 78.233) * 43758.5453); }

void main() {
  float R = vA.z;
  float px = 1.0 / uScale;
  float wear = vC.y;
  float pin = vC.z;
  float energy = max(vC.w, 0.05);

  // vector from the swept pin centre (the tip moves during contact)
  vec2 s = vB.xy * 0.5;
  vec2 ab = 2.0 * s;
  vec2 pa = vLocal + s;
  float h = clamp(dot(pa, ab) / max(dot(ab, ab), 1e-14), 0.0, 1.0);
  vec2 dv = pa - ab * h;
  float d = length(dv);

  // Ribbon fabric: plain weave, sampled where on the ribbon this pin struck.
  // Each thread is a rounded bundle of fine filaments; the thread on top at a
  // crossing stands highest. fab = height of the fabric face, 0..1.
  float pitch = uWeave.x;
  float wlod = clamp((pitch * uScale - 1.5) / 3.0, 0.0, 1.0);
  float fab = 0.6;
  if (wlod > 0.0) {
    vec2 ru = vB.zw + vLocal;
    float ca = cos(uWeave.y), sa = sin(uWeave.y);
    vec2 q = vec2(ca * ru.x - sa * ru.y, sa * ru.x + ca * ru.y) / pitch;
    vec2 cell = floor(q + 0.5);
    vec2 g = q - cell; // −0.5..0.5 inside the crossing
    float over = mod(cell.x + cell.y, 2.0);
    // across-thread profile (rounded) and the dip where it passes under
    float warp = sqrt(max(0.0, 1.0 - (g.x * g.x) / 0.18)) * (0.8 + 0.2 * cos(6.2831853 * g.y));
    float weft = sqrt(max(0.0, 1.0 - (g.y * g.y) / 0.18)) * (0.8 + 0.2 * cos(6.2831853 * g.x));
    float face = over > 0.5 ? max(warp, 0.7 * weft) : max(weft, 0.7 * warp);
    // filaments: fine ridges along the thread on top
    float flod = clamp(pitch * uScale / 24.0 - 0.5, 0.0, 1.0);
    float across = over > 0.5 ? g.x : g.y;
    float fil = 1.0 - flod * 0.22 * abs(sin(across * 31.4 + h01(ivec2(cell), 7u) * 6.28));
    fab = mix(0.6, face * fil, wlod);
  }
  float inkF = mix(1.0, (0.4 + 0.75 * fab) / 0.85, uWeave.z); // ink is carried on the threads

  // ---- far zoom: ink-conserving soft disc
  float cov = clamp((R - d) / (2.0 * vW) + 0.5, 0.0, 1.0);
  float cB = cov * vNorm;
  float mB = vA.w * mix(1.0, inkF, wlod);

  // ---- near zoom: contact model
  float det = clamp((R * uScale - 1.5) / 3.0, 0.0, 1.0);
  float cD = 0.0, mD = 0.0;
  if (det > 0.0) {
    vec2 anchor = floor(vA.xy * 4.0) / 4.0;
    vec2 loc = vA.xy - anchor + vLocal;

    // pin tip outline: slightly oval, worn pins get a flat on one side
    float ang = pinHash(pin, 1.0) * 6.2831853;
    float ell = 0.02 + 0.1 * wear * pinHash(pin, 2.0);
    vec2 e = vec2(cos(ang), sin(ang));
    vec2 q = vec2(dot(dv, e) * (1.0 + ell), dot(dv, vec2(-e.y, e.x)) * (1.0 - ell)) / R;
    float rho = length(q);
    float chip = 0.22 * wear * pinHash(pin, 3.0);
    float ca2 = pinHash(pin, 4.0) * 6.2831853;
    float sdf = max(rho - 1.0, dot(q, vec2(cos(ca2), sin(ca2))) - (1.0 - chip)) * R; // in, > 0 outside

    // paper surface height from the fibre network (averaged when unresolved)
    float plod = clamp(uScale / 1800.0 - 0.6, 0.0, 1.0);
    float H = plod > 0.0 ? mix(0.42, fibres(anchor, loc), plod) : 0.42;

    // ink wicks a short way along fibres it touches: raised fibres reach out
    float fs = sdf - uDetail.y * smoothstep(0.6, 0.95, H) * plod;
    float edge = clamp(0.5 - fs / px, 0.0, 1.0);

    // pressure under the tip: a fresh flat pin loads its rim (flat-punch
    // contact), a worn rounded pin loads its centre (Hertz-like dome)
    float rr = min(rho, 0.995);
    float pFlat = 0.6 + 0.2 * min(inversesqrt(1.0 - rr * rr), 3.0);
    float pDome = 1.5 * sqrt(1.0 - rr * rr);
    float P = mix(pFlat, pDome, wear);
    // fabric squeezed around the pin carries a little pressure past its edge
    float halo = uDetail.z > 0.0 ? 0.35 * exp(-max(sdf, 0.0) / uDetail.z) : 0.0;
    float press = mix(halo, P, edge) * energy * (0.6 + 0.55 * fab);

    // contact: the ribbon reaches high fibres first; valleys need more pressure
    float need = uDetail.x * 1.1 * (1.0 - H);
    float t = smoothstep(-0.05, 0.05, press - need);

    cD = t;
    // fibre tops take up a little more ink than the filler between them
    mD = vA.w / energy * inkF * (0.5 + 0.5 * press) * (0.8 + 0.4 * H);
  }

  float c = mix(cB, cD, det);
  if (c <= 0.0) discard;
  float mass = mix(mB, mD, det);
  // Two sums per pixel, so tone holds at every zoom: the share of the pixel
  // covered by ink (C) and the area-weighted optical depth k·mass (D).
  vec4 m = vec4(equal(vec4(floor(vC.x + 0.5)), vec4(0.0, 1.0, 2.0, 3.0)));
  oD = m * (c * uK * mass);
  oC = m * c;
}`;

export const FULL_VS = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

export const BLUR_FS = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
uniform vec2 uDir; // one texel along the blur axis
uniform float uSigma; // px
out vec4 o;
void main() {
  vec4 acc = vec4(0.0);
  float ws = 0.0;
  for (int i = -6; i <= 6; i++) {
    float fi = float(i);
    float w = exp(-0.125 * fi * fi);
    acc += texture(uTex, vUv + uDir * fi * uSigma * 0.5) * w;
    ws += w;
  }
  o = acc / ws;
}`;

export const COMP_FS = `#version 300 es
precision highp float;
precision highp int;
in vec2 vUv;
uniform sampler2D uAccum;
uniform sampler2D uBlur;
uniform sampler2D uCov;
uniform sampler2D uBlurC;
uniform float uBleed;
uniform vec2 uOrigin;
uniform float uScale;
uniform vec2 uRes;
uniform vec3 uPaper;
uniform vec3 uInk;
uniform vec3 uBg;
uniform float uFiber;
uniform float uAbsorb;
uniform vec4 uRect; // paper x0, y0, x1, y1 (in)
uniform vec3 uTractor; // strip width, sheet length, enabled
out vec4 o;
${PAPER_NOISE}

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y);
}
// paper formation + fibres; octaves fade out before they alias
float fiber(vec2 p, float px) {
  float v = 0.0, ws = 0.0, freq = 9.0, amp = 0.4;
  for (int i = 0; i < 7; i++) {
    float lod = clamp((0.45 - freq * px) / 0.2, 0.0, 1.0);
    vec2 q = p * freq;
    if (i >= 3) q = vec2(q.x * 1.7, q.y * 0.3); // fibres run along the paper
    v += amp * lod * (vnoise(q + float(i) * 17.31) - 0.5);
    ws += amp;
    freq *= 2.2;
    amp = i == 0 ? 0.8 : amp * 0.8;
  }
  return 0.5 + v / ws * 1.8;
}

// colours come in as sRGB; light is mixed in linear space and encoded on output
vec3 toLin(vec3 c) { return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)); }
vec3 toSrgb(vec3 c) { c = clamp(c, 0.0, 1.0); return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }

void main() {
  vec2 dev = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y);
  vec2 p = uOrigin + dev / uScale;
  float px = 1.0 / uScale;
  float edge = min(min(p.x - uRect.x, uRect.z - p.x), min(p.y - uRect.y, uRect.w - p.y));
  float inside = clamp(edge / px + 0.5, 0.0, 1.0);
  vec3 perfTint = vec3(1.0);
  if (uTractor.z > 0.5) {
    float strip = uTractor.x;
    float hy = (floor(p.y / 0.5) + 0.5) * 0.5;
    float dx = min(abs(p.x - (uRect.x + strip * 0.5)), abs(p.x - (uRect.z - strip * 0.5)));
    float dh = length(vec2(dx, p.y - hy));
    inside *= clamp((dh - 0.078) / px + 0.5, 0.0, 1.0);
    // micro-perforations: edge strips and sheet folds
    float dash = step(0.45, fract(p.y / 0.045));
    float lx = min(abs(p.x - (uRect.x + strip)), abs(p.x - (uRect.z - strip)));
    float perf = clamp(1.0 - lx / max(px, 0.003), 0.0, 1.0) * dash;
    float sy = abs(p.y - floor(p.y / uTractor.y + 0.5) * uTractor.y);
    float dashx = step(0.45, fract(p.x / 0.045));
    perf = max(perf, clamp(1.0 - sy / max(px, 0.003), 0.0, 1.0) * dashx * step(0.01, p.y) * step(p.y, uRect.w - 0.01));
    perfTint = vec3(1.0 - 0.22 * perf);
  }
  // soft drop shadow outside the sheet
  vec2 sp = p - vec2(0.03, 0.05);
  vec2 dd = max(vec2(uRect.x - sp.x, sp.x - uRect.z), vec2(uRect.y - sp.y, sp.y - uRect.w));
  float outD = length(max(vec2(max(dd.x, 0.0), max(dd.y, 0.0)), 0.0));
  vec3 bg = toLin(uBg) * (1.0 - 0.5 * exp(-outD / 0.08));

  float f = fiber(p, px);
  float bl = clamp(uBleed * (0.6 + 0.8 * f), 0.0, 1.0);
  vec4 D = mix(texture(uAccum, vUv), texture(uBlur, vUv), bl) * (1.0 + uAbsorb * (f - 0.5) * 2.0);
  vec4 C = mix(texture(uCov, vUv), texture(uBlurC, vUv), bl);
  vec4 U = min(C, vec4(1.0));
  vec4 dens = U * (1.0 - exp(-D / max(U, vec4(1e-4))));
  // subtractive inks; only K is used for now, C/M/Y are ready for later
  vec3 cmy = dens.rgb;
  float k = dens.a;
  vec3 paper = toLin(uPaper) * (1.0 - uFiber * 0.06 * (f - 0.5) * 2.0) * toLin(perfTint);
  float rl = clamp(uScale / 1800.0 - 0.6, 0.0, 1.0);
  if (rl > 0.0 && inside > 0.0) {
    vec2 anchor = floor(p * 4.0) / 4.0;
    float H = fibres(anchor, p - anchor);
    paper *= 1.0 - rl * uFiber * 0.16 * (0.55 - H); // fibre tops catch the light
  }
  // cyan absorbs red, magenta green, yellow blue
  vec3 col = paper * (vec3(1.0) - 0.9 * cmy);
  col *= mix(vec3(1.0), toLin(uInk), k);
  o = vec4(toSrgb(mix(bg, col, inside)), 1.0);
}`;
