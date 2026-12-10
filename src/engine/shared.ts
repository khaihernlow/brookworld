import * as THREE from 'three';

/**
 * Uniforms every shader in the world reads. They are shared by reference, so setting a value here reaches all of them.
 * Colours are linear, in the renderer's working space.
 */
export const U = {
  uTime: { value: 0 },
  uSunDir: { value: new THREE.Vector3(0, 1, 0) },
  uSunColor: { value: new THREE.Color(1, 1, 1) }, // direct sun (or moon) light reaching the ground
  uLightDir: { value: new THREE.Vector3(0, 1, 0) }, // the light that casts shadows: the sun, or the moon at night
  uMoonDir: { value: new THREE.Vector3(0, -1, 0) },
  uMoonPhase: { value: 0.5 },
  uMoonLight: { value: 0 },
  uStarMat: { value: new THREE.Matrix3() },
  uNight: { value: 0 }, // 0 day .. 1 full night (sun below -12 deg)
  uLamps: { value: 0 }, // street and window lights, 0..1
  uCloudLow: { value: 0.2 },
  uCloudMid: { value: 0 },
  uCloudHigh: { value: 0 },
  uOvercast: { value: 0 },
  uCloudOffset: { value: new THREE.Vector2() }, // metres the cloud field has drifted
  uFogColor: { value: new THREE.Color(0.6, 0.7, 0.8) },
  uFogDensity: { value: 0.00012 },
  uSunScatter: { value: new THREE.Color(0, 0, 0) },
  uWet: { value: 0 },
  uSnow: { value: 0 }, // snow lying on the ground, 0..1
  uLeaf: { value: 1 }, // deciduous canopy: 0 bare .. 1 full
  uAutumn: { value: 0 },
  uWind: { value: new THREE.Vector2(1, 0) }, // m/s, toward which it blows
  uGlow: { value: new THREE.Color(0, 0, 0) }, // light pollution under the clouds and on the horizon at night
  uExposure: { value: 1 },
  uHour: { value: 12 },
  uFlash: { value: 0 }, // lightning
  uSkyCube: { value: null as THREE.CubeTexture | null }, // the clear sky, for the colour of haze
};

export const NOISE_GLSL = /* glsl */ `
float bwHash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float bwHash3(vec3 p) { p = fract(p * vec3(.1031, .1030, .0973)); p += dot(p, p.yxz + 33.33); return fract((p.x + p.y) * p.z); }
float bwNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(bwHash(i), bwHash(i + vec2(1, 0)), u.x), mix(bwHash(i + vec2(0, 1)), bwHash(i + vec2(1, 1)), u.x), u.y);
}
float bwFbm(vec2 p, int oct) {
  float s = 0.0, a = 0.5, n = 0.0;
  mat2 r = mat2(0.8, -0.6, 0.6, 0.8);
  for (int i = 0; i < 6; i++) { if (i >= oct) break; s += a * bwNoise(p); n += a; p = r * p * 2.03 + 17.1; a *= 0.5; }
  return s / n;
}
`;

/** One cloud field for the sky and for the shadows it throws, so a cloud overhead darkens the ground beneath it. */
export const CLOUD_GLSL = /* glsl */ `
uniform float uCloudLow, uCloudMid, uCloudHigh, uOvercast;
uniform vec2 uCloudOffset;
const float CLOUD_LOW_H = 1400.0;
const float CLOUD_MID_H = 3800.0;
const float CLOUD_HIGH_H = 8500.0;
float coverMap(float n, float cover, float soft) {
  // the field's values cluster about 0.5; shift the threshold so roughly 'cover' of the sky is cloud
  float t = mix(0.78, 0.22, cover);
  return smoothstep(t - soft * 0.5, t + soft, n);
}
float cloudLow(vec2 xz, int oct) {
  if (uCloudLow < 0.01) return 0.0;
  vec2 p = (xz + uCloudOffset) / 2200.0;
  float n = bwFbm(p, oct);
  return coverMap(n, uCloudLow, 0.16) * smoothstep(0.0, 0.08, uCloudLow);
}
float cloudMid(vec2 xz, int oct) {
  if (uCloudMid < 0.01) return 0.0;
  vec2 p = (xz + uCloudOffset * 1.6) / vec2(5200.0, 3400.0) + 31.7;
  return coverMap(bwFbm(p, oct), uCloudMid, 0.2) * smoothstep(0.0, 0.08, uCloudMid);
}
float cloudHigh(vec2 xz, int oct) {
  if (uCloudHigh < 0.01) return 0.0;
  vec2 p = (xz + uCloudOffset * 2.5) / vec2(9000.0, 2600.0) + 71.3; // streaks of cirrus
  return coverMap(bwFbm(p, oct), uCloudHigh, 0.35) * 0.7 * smoothstep(0.0, 0.08, uCloudHigh);
}
/** 1 in full sun, less under cloud. */
float cloudShadow(vec3 wp, vec3 sunDir) {
  float sy = max(sunDir.y, 0.06);
  vec2 lo = wp.xz + sunDir.xz / sy * (CLOUD_LOW_H - wp.y);
  vec2 mi = wp.xz + sunDir.xz / sy * (CLOUD_MID_H - wp.y);
  float d = cloudLow(lo, 3) * 0.82 + cloudMid(mi, 2) * 0.55 + uCloudHigh * 0.12;
  return clamp(1.0 - d, 0.06, 1.0) * (1.0 - uOvercast * 0.97);
}
`;

/** Aerial perspective: haze that thickens with distance and glows toward the sun. Replaces three's fog. */
export const ATMO_GLSL = /* glsl */ `
uniform vec3 uFogColor, uSunScatter, uSunDir;
uniform float uFogDensity;
uniform samplerCube uSkyCube;
vec3 applyAtmo(vec3 col, vec3 wp) {
  vec3 d = wp - cameraPosition;
  float dist = length(d);
  vec3 v = d / max(dist, 1e-3);
  // denser near the ground: integrate an exponential falloff with height along the ray
  float h0 = max(cameraPosition.y - 25.0, 0.0), h1 = max(wp.y - 25.0, 0.0);
  float k = 1.0 / 700.0;
  float dh = h1 - h0;
  float hf = abs(dh) < 1.0 ? exp(-h0 * k) : (exp(-h0 * k) - exp(-h1 * k)) / (dh * k);
  float tau = uFogDensity * dist * hf;
  float ext = 1.0 - exp(-tau);
  // the haze is the colour of the sky just above the horizon in that direction, greyed under cloud
  vec3 sky = textureCube(uSkyCube, normalize(vec3(v.x, max(v.y, 0.0) * 0.5 + 0.03, v.z))).rgb;
  vec3 fc = mix(sky, uFogColor, uOvercast * 0.85) + uGlow * 1.6;
  return mix(col, fc, ext);
}
`;

/** World position from the view position that every three.js material carries. */
const WORLD_POS_GLSL = /* glsl */ `
vec3 bwWorldPos(vec3 viewPos) {
  mat3 r = mat3(viewMatrix);
  return transpose(r) * (viewPos - viewMatrix[3].xyz);
}
`;

const SHARED_HEADER = NOISE_GLSL + CLOUD_GLSL + '\nuniform vec3 uGlow;\n' + ATMO_GLSL + WORLD_POS_GLSL + /* glsl */ `
uniform float uWet, uSnow, uNight, uLamps, uTime, uFlash, uLeaf, uAutumn;
uniform vec3 uLightDir;
uniform vec2 uWind;
`;

/**
 * Hooks a three.js material into the world: cloud shadows on the sun, aerial perspective in place of fog, and the
 * shared uniforms. `extra` lets a material add its own code at named points.
 */
export function patchMaterial<T extends THREE.Material>(
  mat: T,
  extra: {
    uniforms?: Record<string, THREE.IUniform>;
    vertexHeader?: string;
    /** runs where objectNormal is set, before it is transformed */
    vertexNormal?: string;
    vertexBegin?: string;
    vertexWorld?: string;
    fragmentHeader?: string;
    /** runs after the map is sampled: may change diffuseColor, and set roughnessFactor/metalnessFactor later via `afterRoughness` */
    fragmentColor?: string;
    afterRoughness?: string;
    afterNormal?: string;
    emissive?: string;
    beforeOutput?: string;
  } = {},
  key = '',
): T {
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, U, extra.uniforms ?? {});
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>\nvarying vec3 vBwWorld;\n${NOISE_GLSL}\nuniform float uTime;\nuniform vec2 uWind;\n${extra.vertexHeader ?? ''}`)
      .replace('#include <beginnormal_vertex>', `#include <beginnormal_vertex>\n${extra.vertexNormal ?? ''}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${extra.vertexBegin ?? ''}`)
      .replace('#include <worldpos_vertex>', `#include <worldpos_vertex>\n{ vec4 bwW = modelMatrix * vec4(transformed, 1.0);\n#ifdef USE_INSTANCING\n bwW = modelMatrix * instanceMatrix * vec4(transformed, 1.0);\n#endif\n vBwWorld = bwW.xyz; }\n${extra.vertexWorld ?? ''}`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying vec3 vBwWorld;\n${SHARED_HEADER}\n${extra.fragmentHeader ?? ''}`)
      .replace('#include <map_fragment>', `#include <map_fragment>\n${extra.fragmentColor ?? ''}`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>\n${extra.afterRoughness ?? ''}`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>\n${extra.afterNormal ?? ''}`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>\n${extra.emissive ?? ''}`)
      // the sun (or moon) is also shaded by the clouds, with or without shadow maps
      .replace(
        '#include <lights_fragment_begin>',
        THREE.ShaderChunk.lights_fragment_begin.replace(
          'getDirectionalLightInfo( directionalLight, directLight );',
          'getDirectionalLightInfo( directionalLight, directLight );\n\t\tdirectLight.color *= cloudShadow(vBwWorld, uLightDir);',
        ),
      )
      .replace('#include <fog_fragment>', `${extra.beforeOutput ?? ''}\ngl_FragColor.rgb = applyAtmo(gl_FragColor.rgb, vBwWorld);`);
  };
  mat.customProgramCacheKey = () => 'bw-' + key;
  return mat;
}

export const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
export const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
