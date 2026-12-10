/**
 * Single-scattering atmosphere (Rayleigh, Mie, ozone) in GLSL and, for the colours the CPU needs (sunlight, haze),
 * the same model in TypeScript. After the well-known formulation by O'Neil and Hillaire, simplified to one pass.
 */
export const R_PLANET = 6371e3;
export const R_ATMOS = 6471e3;
export const K_RLH = [5.5e-6, 13.0e-6, 22.4e-6];
export const K_OZONE = [0.65e-6, 1.881e-6, 0.085e-6];
export const SH_RLH = 8e3;
export const SH_MIE = 1.2e3;
export const SUN_I = 22;

export const ATMOS_GLSL = /* glsl */ `
#define BW_PI 3.14159265
uniform float uMie;      // Mie scattering coefficient: more with haze
uniform float uMieG;
vec2 bwRsi(vec3 r0, vec3 rd, float sr) {
  float b = 2.0 * dot(rd, r0), c = dot(r0, r0) - sr * sr, d = b * b - 4.0 * c;
  if (d < 0.0) return vec2(1e5, -1e5);
  d = sqrt(d);
  return vec2((-b - d) * 0.5, (-b + d) * 0.5);
}
vec3 bwAtmosphere(vec3 r, float camAlt, vec3 pSun, float iSun) {
  const float rP = ${R_PLANET.toFixed(1)}, rA = ${R_ATMOS.toFixed(1)};
  const vec3 kRlh = vec3(${K_RLH.map((v) => v.toExponential(3)).join(',')});
  const vec3 kOzo = vec3(${K_OZONE.map((v) => v.toExponential(3)).join(',')});
  vec3 r0 = vec3(0.0, rP + camAlt, 0.0);
  vec2 p = bwRsi(r0, r, rA);
  if (p.x > p.y) return vec3(0.0);
  vec2 pg = bwRsi(r0, r, rP);
  if (pg.x > 0.0 && pg.x <= pg.y) p.y = min(p.y, pg.x);
  p.x = max(p.x, 0.0);
  const int I_STEPS = 16, J_STEPS = 6;
  float iStep = (p.y - p.x) / float(I_STEPS);
  float iT = p.x;
  vec3 tR = vec3(0.0), tM = vec3(0.0);
  float odR = 0.0, odM = 0.0;
  float mu = dot(r, pSun), mumu = mu * mu, g = uMieG, gg = g * g;
  float phR = 3.0 / (16.0 * BW_PI) * (1.0 + mumu);
  float phM = 3.0 / (8.0 * BW_PI) * ((1.0 - gg) * (mumu + 1.0)) / (pow(1.0 + gg - 2.0 * mu * g, 1.5) * (2.0 + gg));
  for (int i = 0; i < I_STEPS; i++) {
    vec3 ip = r0 + r * (iT + iStep * 0.5);
    float ih = length(ip) - rP;
    float sR = exp(-ih / ${SH_RLH.toFixed(1)}) * iStep, sM = exp(-ih / ${SH_MIE.toFixed(1)}) * iStep;
    odR += sR; odM += sM;
    // light that reaches this point; none if the planet is in the way
    vec2 hp = bwRsi(ip, pSun, rP);
    if (!(hp.x > 0.0 && hp.x <= hp.y)) {
      float jStep = bwRsi(ip, pSun, rA).y / float(J_STEPS);
      float jR = 0.0, jM = 0.0, jT = 0.0;
      for (int j = 0; j < J_STEPS; j++) {
        vec3 jp = ip + pSun * (jT + jStep * 0.5);
        float jh = length(jp) - rP;
        jR += exp(-jh / ${SH_RLH.toFixed(1)}) * jStep; jM += exp(-jh / ${SH_MIE.toFixed(1)}) * jStep;
        jT += jStep;
      }
      vec3 att = exp(-(uMie * 1.1 * (odM + jM) + kRlh * (odR + jR) + kOzo * 1.9 * (odR + jR)));
      tR += sR * att; tM += sM * att;
    }
    iT += iStep;
  }
  return iSun * (phR * kRlh * tR + phM * uMie * tM);
}
`;

type V3 = [number, number, number];

function rsi(r0: V3, rd: V3, sr: number): [number, number] {
  const b = 2 * (rd[0] * r0[0] + rd[1] * r0[1] + rd[2] * r0[2]);
  const c = r0[0] * r0[0] + r0[1] * r0[1] + r0[2] * r0[2] - sr * sr;
  let d = b * b - 4 * c;
  if (d < 0) return [1e5, -1e5];
  d = Math.sqrt(d);
  return [(-b - d) / 2, (-b + d) / 2];
}

function hitsPlanet(from: V3, dir: V3) {
  const [a, b] = rsi(from, dir, R_PLANET);
  return a > 0 && a <= b;
}

function od(from: V3, dir: V3, steps: number): [number, number] {
  const len = rsi(from, dir, R_ATMOS)[1];
  const st = len / steps;
  let r = 0, m = 0;
  for (let j = 0; j < steps; j++) {
    const t = st * (j + 0.5);
    const p: V3 = [from[0] + dir[0] * t, from[1] + dir[1] * t, from[2] + dir[2] * t];
    const h = Math.hypot(p[0], p[1], p[2]) - R_PLANET;
    r += Math.exp(-h / SH_RLH) * st;
    m += Math.exp(-h / SH_MIE) * st;
  }
  return [r, m];
}

/** Fraction of sunlight (per channel) that reaches a point at altitude `alt` from direction `sun`. */
export function transmittance(sun: V3, kMie: number, alt = 50): V3 {
  const r0: V3 = [0, R_PLANET + alt, 0];
  // below the geometric horizon the Sun still lights through the limb a little: bend it up to the horizon
  const s: V3 = [sun[0], Math.max(sun[1], 0.012), sun[2]];
  const n = Math.hypot(...s);
  const d: V3 = [s[0] / n, s[1] / n, s[2] / n];
  if (hitsPlanet(r0, d)) return [0, 0, 0];
  const [r, m] = od(r0, d, 24);
  return [0, 1, 2].map((i) => Math.exp(-(kMie * 1.1 * m + K_RLH[i] * r + K_OZONE[i] * 1.9 * r))) as V3;
}

/** Sky radiance in a direction, with the same model as the shader (fewer steps). */
export function skyRadiance(dir: V3, sun: V3, iSun: number, kMie: number, g: number, alt = 50): V3 {
  const r0: V3 = [0, R_PLANET + alt, 0];
  let [p0, p1] = rsi(r0, dir, R_ATMOS);
  if (hitsPlanet(r0, dir)) p1 = Math.min(p1, rsi(r0, dir, R_PLANET)[0]);
  p0 = Math.max(p0, 0);
  const steps = 12;
  const st = (p1 - p0) / steps;
  let odR = 0, odM = 0;
  const tR = [0, 0, 0], tM = [0, 0, 0];
  const mu = dir[0] * sun[0] + dir[1] * sun[1] + dir[2] * sun[2];
  const phR = (3 / (16 * Math.PI)) * (1 + mu * mu);
  const phM = ((3 / (8 * Math.PI)) * ((1 - g * g) * (mu * mu + 1))) / (Math.pow(1 + g * g - 2 * mu * g, 1.5) * (2 + g * g));
  for (let i = 0; i < steps; i++) {
    const t = p0 + st * (i + 0.5);
    const p: V3 = [r0[0] + dir[0] * t, r0[1] + dir[1] * t, r0[2] + dir[2] * t];
    const h = Math.hypot(...p) - R_PLANET;
    const sR = Math.exp(-h / SH_RLH) * st, sM = Math.exp(-h / SH_MIE) * st;
    odR += sR; odM += sM;
    if (hitsPlanet(p, sun)) continue;
    const [jR, jM] = od(p, sun, 5);
    for (let c = 0; c < 3; c++) {
      const att = Math.exp(-(kMie * 1.1 * (odM + jM) + K_RLH[c] * (odR + jR) + K_OZONE[c] * 1.9 * (odR + jR)));
      tR[c] += sR * att;
      tM[c] += sM * att;
    }
  }
  return [0, 1, 2].map((c) => iSun * (phR * K_RLH[c] * tR[c] + phM * kMie * tM[c])) as V3;
}
