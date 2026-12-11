import * as THREE from 'three';
import { ATMOS_GLSL, SUN_I, skyRadiance, transmittance } from './atmosphere.ts';
import { CLOUD_GLSL, NOISE_GLSL, U, lerp, smooth } from './shared.ts';
import { dirFromAltAz, equatorialBasis, type Sky } from '../astro.ts';
import { CENTER } from '../geo.ts';

/**
 * The sky: physical scattering for the dome and for image-based light, the Sun and Moon where they really are,
 * stars turning with sidereal time, clouds from the observed cover, and the glow of Long Island and New York at night.
 */
const MODE_BASE = 0, MODE_ENV = 1, MODE_DOME = 2;

const SKY_VERT = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = position;
  vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  gl_Position = p.xyww; // on the far plane
}`;

const SKY_FRAG = /* glsl */ `
precision highp float;
varying vec3 vDir;
uniform vec3 uSunDir, uMoonDir, uLightDir;
uniform float uSunI, uMoonI, uMoonPhase, uNight, uStars, uFlash, uTime, uCamAlt;
uniform vec3 uSunDisk, uCloudSun, uCloudAmb, uGlow, uFogColor, uZenith;
uniform mat3 uStarMat;
uniform vec3 uCamXZ;
uniform samplerCube uSkyBase;
${NOISE_GLSL}
${CLOUD_GLSL}
${ATMOS_GLSL}

vec3 starField(vec3 d) {
  vec3 eq = uStarMat * d;
  vec3 col = vec3(0.0);
  float px = fwidth(d.x) + fwidth(d.y) + fwidth(d.z);
  for (int s = 0; s < 2; s++) {
    float sc = s == 0 ? 260.0 : 520.0;
    vec3 p = eq * sc;
    vec3 i = floor(p);
    float h = bwHash3(i + float(s) * 17.0);
    float thresh = s == 0 ? 0.9975 : 0.9992;
    if (h > thresh) {
      vec3 o = vec3(bwHash3(i + 1.7), bwHash3(i + 4.3), bwHash3(i + 9.1)) - 0.5;
      vec3 c = (i + 0.5 + o * 0.6) / sc;
      float dist = length(eq - c * (1.0 / length(c)));
      float r = max(px * 0.9, 0.0006);
      float mag = pow((h - thresh) / (1.0 - thresh), 3.0);
      float tw = 0.75 + 0.25 * sin(uTime * (3.0 + h * 7.0) + h * 40.0);
      vec3 tint = mix(vec3(0.75, 0.85, 1.0), vec3(1.0, 0.85, 0.65), bwHash3(i + 3.3));
      col += tint * (0.12 + 1.6 * mag) * tw * smoothstep(r, 0.0, dist) * (s == 0 ? 1.0 : 0.45);
    }
  }
  // the Milky Way: a soft band about the galactic plane (pole at RA 192.86, Dec 27.13)
  vec3 gp = vec3(-0.8676, -0.1981, 0.4560);
  float b = dot(eq, gp);
  float band = exp(-b * b * 28.0) * (0.5 + 0.5 * bwFbm(vec2(atan(eq.y, eq.x) * 6.0, b * 20.0), 4));
  col += vec3(0.55, 0.6, 0.75) * band * 0.025; // barely there under Long Island's glow
  return col;
}

vec3 moonDisk(vec3 d) {
  float R = 0.0105; // drawn a little larger than life (0.0045 rad) so it reads on a phone
  vec3 m = normalize(uMoonDir);
  float c = dot(d, m);
  if (c < cos(R * 1.3)) return vec3(0.0);
  vec3 t1 = normalize(cross(m, vec3(0.0, 1.0, 0.0)));
  vec3 t2 = cross(t1, m);
  vec2 q = vec2(dot(d - m, t1), dot(d - m, t2)) / R;
  float rr = dot(q, q);
  if (rr > 1.0) return vec3(0.0);
  vec3 n = normalize(q.x * t1 + q.y * t2 - sqrt(1.0 - rr) * m);
  float lit = smoothstep(-0.05, 0.12, dot(n, normalize(uSunDir - m * 0.0)));
  float maria = 0.72 + 0.28 * bwFbm(q * 2.6 + 3.0, 4);
  float edge = smoothstep(1.0, 0.94, rr);
  vec3 col = vec3(1.0, 0.97, 0.9) * maria * (lit * 1.0 + 0.012) * edge;
  return col;
}

vec4 cloudLayer(vec3 d, float h, int which, int oct) {
  if (d.y <= 0.002) return vec4(0.0);
  float t = (h - uCamAlt) / d.y;
  vec2 p = uCamXZ.xz + d.xz * t;
  float dens = which == 0 ? cloudLow(p, oct) : which == 1 ? cloudMid(p, oct) : cloudHigh(p, oct);
  if (dens <= 0.001) return vec4(0.0);
  // light toward the sun: a cloud further along that path shades this one
  vec2 toS = normalize(uLightDir.xz + 1e-4) * (which == 2 ? 300.0 : 420.0);
  float ds = which == 0 ? cloudLow(p + toS, max(oct - 2, 2)) : which == 1 ? cloudMid(p + toS, max(oct - 2, 2)) : cloudHigh(p + toS, 2);
  float thick = which == 0 ? 1.0 : which == 1 ? 0.7 : 0.25;
  float shade = exp(-ds * 2.2 * thick);
  float mu = dot(d, uLightDir);
  float g = 0.6, hg = (1.0 - g * g) / pow(1.0 + g * g - 2.0 * g * mu, 1.5) / 12.566;
  float silver = hg * 5.0 * (1.0 - dens * 0.6);
  vec3 sunL = uCloudSun * (shade * (0.55 + silver) + (1.0 - shade) * 0.08);
  // under a full deck the sun only diffuses through: grey, dimmer, no lining
  sunL = mix(sunL, vec3(dot(sunL, vec3(0.2126, 0.7152, 0.0722))), uOvercast) * (1.0 - 0.6 * uOvercast);
  // underside of a thick deck is darker; and over Long Island at night it is lit orange from below
  vec3 amb = uCloudAmb * mix(1.05, 0.55, dens * thick * uOvercast) + uGlow * (which == 0 ? 2.2 : 0.9);
  vec3 col = sunL * mix(1.0, 0.75, dens * thick) + amb;
  col += vec3(0.75, 0.8, 1.0) * uFlash * (which == 0 ? 3.0 : 1.0);
  float fade = exp(-t / (which == 2 ? 45000.0 : 26000.0)) * mix(smoothstep(0.015, 0.09, d.y), 1.0, uOvercast);
  return vec4(col, clamp(dens * fade * (which == 2 ? 0.75 : 1.0), 0.0, 1.0));
}

void main() {
  vec3 d = normalize(vDir);
  vec3 col;
#if MODE == ${MODE_DOME}
  col = textureCube(uSkyBase, d).rgb;
#else
  col = bwAtmosphere(normalize(vec3(d.x, max(d.y, 0.0), d.z)), uCamAlt, uSunDir, uSunI);
  col += bwAtmosphere(normalize(vec3(d.x, max(d.y, 0.0), d.z)), uCamAlt, uMoonDir, uMoonI);
#endif
#if MODE != ${MODE_BASE}
  // airglow and light pollution: a floor of light on the night sky, strongest low and toward New York (WSW)
  vec2 hz = normalize(d.xz + 1e-5);
  float nyc = max(dot(hz, vec2(-0.94, 0.34)), 0.0);
  float low = exp(-max(d.y, 0.0) * 7.0);
  col += uGlow * (0.12 + low * (1.0 + 2.0 * nyc * nyc));
  col += vec3(0.0015, 0.002, 0.004) * uNight;
#endif
#if MODE == ${MODE_DOME}
  if (d.y > -0.02) {
    float hide = 1.0 - uOvercast;
    col += starField(d) * uStars * hide * smoothstep(-0.02, 0.15, d.y);
    // the Sun: limb-darkened disc
    float sc = dot(d, uSunDir);
    float sr = 0.00475;
    if (sc > cos(sr * 1.5)) {
      float x = clamp(acos(min(sc, 1.0)) / sr, 0.0, 1.0);
      float limb = 1.0 - 0.6 * (1.0 - sqrt(max(1.0 - x * x, 0.0)));
      col += uSunDisk * limb * smoothstep(1.0, 0.92, x) * hide;
    }
    col += moonDisk(d) * uMoonI * 9000.0 * (1.0 - uOvercast * 0.97);
  }
#endif
#if MODE != ${MODE_BASE}
  int oct = MODE == ${MODE_DOME} ? 5 : 3;
  vec4 c3 = cloudLayer(d, CLOUD_HIGH_H, 2, oct);
  col = mix(col, c3.rgb, c3.a);
  vec4 c2 = cloudLayer(d, CLOUD_MID_H, 1, oct);
  col = mix(col, c2.rgb, c2.a);
  vec4 c1 = cloudLayer(d, CLOUD_LOW_H, 0, oct);
  col = mix(col, c1.rgb, c1.a);
#endif
  // under a full deck the horizon is the grey of the rain and haze beneath it
  col = mix(col, uFogColor, uOvercast * (1.0 - smoothstep(0.0, 0.3, d.y)) * 0.9);
  // below the horizon, and near it in haze: the haze colour
  float hzMix = smoothstep(0.02, -0.06, d.y);
  col = mix(col, uFogColor, hzMix);
  gl_FragColor = vec4(col, 1.0);
}`;

export interface WeatherState {
  cloudLow: number; cloudMid: number; cloudHigh: number;
  visibilityM: number; humidity: number;
  precipMmH: number; snowfallCmH: number; snowDepthM: number;
  windMps: number; windFromDeg: number; tempC: number;
  code: number; // WMO weather code
  thunder: boolean;
}

export class SkySystem {
  readonly dome: THREE.Mesh;
  readonly sun = new THREE.DirectionalLight(0xffffff, 1);
  private baseCube: THREE.WebGLCubeRenderTarget;
  private envCube: THREE.WebGLCubeRenderTarget;
  private baseCam: THREE.CubeCamera;
  private envCam: THREE.CubeCamera;
  private baseScene = new THREE.Scene();
  private envScene = new THREE.Scene();
  private pmrem: THREE.PMREMGenerator;
  private envRT: THREE.WebGLRenderTarget | undefined = undefined;
  private lastCube = -1e9;
  private lastEnv = -1e9;
  private lastSunAlt = 99;
  private uniforms: Record<string, THREE.IUniform>;
  sunAlt = 0;
  private mieK = 21e-6;
  private skyU: Record<string, THREE.IUniform>;

  constructor(private renderer: THREE.WebGLRenderer, private scene: THREE.Scene, size = 64) {
    this.baseCube = new THREE.WebGLCubeRenderTarget(size, { type: THREE.HalfFloatType, generateMipmaps: false });
    this.envCube = new THREE.WebGLCubeRenderTarget(size, { type: THREE.HalfFloatType, generateMipmaps: false });
    this.baseCam = new THREE.CubeCamera(0.1, 10, this.baseCube);
    this.envCam = new THREE.CubeCamera(0.1, 10, this.envCube);
    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.skyU = {
      uSunI: { value: SUN_I }, uMoonI: { value: 0 }, uStars: { value: 0 },
      uSunDisk: { value: new THREE.Color() }, uCloudSun: { value: new THREE.Color() }, uCloudAmb: { value: new THREE.Color() },
      uZenith: { value: new THREE.Color() }, uCamAlt: { value: 60 }, uCamXZ: { value: new THREE.Vector3() },
      uMie: { value: this.mieK }, uMieG: { value: 0.76 }, uSkyBase: { value: this.baseCube.texture },
    };
    U.uSkyCube.value = this.baseCube.texture;
    this.uniforms = { ...U, ...this.skyU };
    const mk = (mode: number) => new THREE.ShaderMaterial({
      vertexShader: SKY_VERT, fragmentShader: SKY_FRAG, uniforms: this.uniforms, defines: { MODE: mode },
      side: THREE.BackSide, depthWrite: false, depthTest: mode === MODE_DOME,
    });
    const geo = new THREE.SphereGeometry(1, 48, 24);
    this.baseScene.add(new THREE.Mesh(geo, mk(MODE_BASE)));
    this.envScene.add(new THREE.Mesh(geo, mk(MODE_ENV)));
    this.dome = new THREE.Mesh(geo, mk(MODE_DOME));
    this.dome.frustumCulled = false;
    // after the opaque world, so the sky is shaded only where it shows
    this.dome.renderOrder = 1000;
    this.dome.scale.setScalar(5000);
    scene.add(this.dome);

    this.sun.castShadow = true;
    scene.add(this.sun, this.sun.target);
  }

  /** Brings the whole sky to a moment and a weather. `force` re-renders the light probes now (after a time jump). */
  private atmKey = '';
  private atm: { sT: number[]; zen: number[]; zenM: number[]; cloudT: number[]; fog: number[]; toSun: number[] } | null = null;

  private integrate(sunD: THREE.Vector3, moonD: THREE.Vector3, moonI: number) {
    const s: [number, number, number] = [sunD.x, sunD.y, sunD.z], m: [number, number, number] = [moonD.x, moonD.y, moonD.z];
    const fog = [0, 0, 0];
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      const r = skyRadiance([Math.cos(a) * 0.995, 0.1, Math.sin(a) * 0.995], s, SUN_I, this.mieK, 0.76);
      const rm = skyRadiance([Math.cos(a) * 0.995, 0.1, Math.sin(a) * 0.995], m, moonI, this.mieK, 0.76);
      for (let c = 0; c < 3; c++) fog[c] += (r[c] + rm[c]) / 6;
    }
    return {
      sT: transmittance(s, this.mieK),
      zen: skyRadiance([0, 1, 0], s, SUN_I, this.mieK, 0.76),
      zenM: skyRadiance([0, 1, 0], m, moonI, this.mieK, 0.76),
      cloudT: transmittance(s, this.mieK, 1500),
      fog,
      toSun: skyRadiance([sunD.x, Math.max(0.08, sunD.y), sunD.z], s, SUN_I, this.mieK, 0.76),
    };
  }

  update(sky: Sky, w: WeatherState, camera: THREE.Camera, simDtS: number, force: boolean) {
    const sunD = dirFromAltAz(sky.sun.alt, sky.sun.az, new THREE.Vector3());
    const moonD = dirFromAltAz(sky.moon.alt, sky.moon.az, new THREE.Vector3());
    const altDeg = (sky.sun.alt * 180) / Math.PI;
    this.sunAlt = altDeg;
    U.uSunDir.value.copy(sunD);
    U.uMoonDir.value.copy(moonD);
    U.uMoonPhase.value = sky.moon.phase;
    const b = equatorialBasis(sky.lst, CENTER.lat);
    U.uStarMat.value.set(b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8]);

    // haze: Mie scattering rises as visibility falls and with humidity
    const vis = Math.max(200, w.visibilityM);
    this.mieK = Math.min(400e-6, 21e-6 * Math.max(0.6, 22000 / vis) * (1 + Math.max(0, w.humidity - 0.6)));
    this.skyU.uMie.value = this.mieK;
    this.skyU.uMieG.value = 0.76;

    // clouds
    U.uCloudLow.value = w.cloudLow;
    U.uCloudMid.value = w.cloudMid;
    U.uCloudHigh.value = w.cloudHigh;
    const overcast = smooth(0.7, 1.0, Math.max(w.cloudLow, w.cloudMid * 0.9));
    U.uOvercast.value = overcast;
    // clouds drift with the wind aloft, about twice the surface wind, in the direction it blows toward
    const toward = ((w.windFromDeg + 180) * Math.PI) / 180;
    const aloft = Math.max(4, w.windMps * 2.2);
    U.uCloudOffset.value.x -= Math.sin(toward) * aloft * simDtS;
    U.uCloudOffset.value.y -= -Math.cos(toward) * aloft * simDtS;
    U.uWind.value.set(Math.sin(toward) * w.windMps, -Math.cos(toward) * w.windMps);

    // the Sun's light at the ground, and when it is gone, the Moon's
    const day = smooth(-4, 6, altDeg);
    const sunVisible = smooth(-1.2, 1.5, altDeg);
    const moonUp = smooth(-1, 6, (sky.moon.alt * 180) / Math.PI);
    const moonI = SUN_I * 4e-6 * sky.moon.illum * moonUp * 9; // a night-adapted eye's moonlight
    // the scattering integrals depend only on the Sun, the Moon and the haze, which change slowly: computed again
    // only when they have moved (they were sixteen ray marches every frame)
    const key = [sunD.x, sunD.y, sunD.z, moonD.x, moonD.y, moonD.z].map((v) => v.toFixed(3)).join() + `|${this.mieK.toPrecision(3)}|${moonI.toPrecision(3)}`;
    if (key !== this.atmKey) { this.atmKey = key; this.atm = this.integrate(sunD, moonD, moonI); }
    const { sT, zen, zenM, cloudT, fog, toSun } = this.atm!;
    this.skyU.uMoonI.value = moonI;
    const moonL = 0.09 * sky.moon.illum * moonUp; // directional moonlight, brightened like a night film
    const useMoon = altDeg < -3;
    const lightD = useMoon ? moonD : sunD;
    U.uLightDir.value.copy(lightD.y > 0.05 ? lightD : lightD.clone().setY(Math.max(lightD.y, 0.05)).normalize());
    const sunCol = new THREE.Color(sT[0], sT[1], sT[2]).multiplyScalar(SUN_I * sunVisible);
    const moonCol = new THREE.Color(0.55, 0.65, 0.95).multiplyScalar(moonL);
    // fade the light out and back in around the handover, so shadows never jump
    const hand = useMoon ? smooth(-3, -7, altDeg) : 1;
    U.uSunColor.value.copy(useMoon ? moonCol.multiplyScalar(hand) : sunCol);
    this.sun.color.copy(U.uSunColor.value);
    this.sun.intensity = 1;
    this.skyU.uSunDisk.value.copy(new THREE.Color(sT[0], sT[1], sT[2]).multiplyScalar(SUN_I * 2200));

    // night, lamps, stars
    U.uNight.value = smooth(-2, -12, altDeg);
    U.uLamps.value = smooth(4, -4, altDeg + (overcast > 0.6 ? -3 : 0));
    this.skyU.uStars.value = smooth(-8, -16, altDeg) * 0.5 * (1 - sky.moon.illum * smooth(-2, 10, (sky.moon.alt * 180) / Math.PI) * 0.6);
    // light pollution: Long Island's suburbs and New York to the west light the sky and the underside of clouds
    const glow = U.uNight.value * (0.35 + overcast * 1.4 + (1 - vis / 30000) * 0.3);
    U.uGlow.value.setRGB(0.024, 0.019, 0.015).multiplyScalar(glow);

    // light on clouds
    this.skyU.uCloudSun.value.setRGB(cloudT[0], cloudT[1], cloudT[2]).multiplyScalar(SUN_I * 0.16 * smooth(-3, 2, altDeg))
      .add(new THREE.Color(0.5, 0.55, 0.7).multiplyScalar(moonL * 0.25 * (1 - day)));
    this.skyU.uCloudAmb.value.setRGB(zen[0] + zenM[0], zen[1] + zenM[1], zen[2] + zenM[2]).multiplyScalar(1.25)
      .lerp(new THREE.Color(0.32, 0.33, 0.35).multiplyScalar(SUN_I * 0.034 * day + 0.0008), overcast * 0.85);
    this.skyU.uZenith.value.setRGB(zen[0], zen[1], zen[2]);

    // haze colour: the sky near the horizon, averaged around it
    const fogC = new THREE.Color(fog[0], fog[1], fog[2]);
    // under a deck of cloud the haze is the grey of its base
    const base = this.skyU.uCloudAmb.value as THREE.Color;
    const bl = 0.2126 * base.r + 0.7152 * base.g + 0.0722 * base.b;
    fogC.lerp(new THREE.Color(bl * 0.97, bl, bl * 1.04).multiplyScalar(0.85), Math.min(1, overcast * 1.1));
    fogC.add(new THREE.Color(U.uGlow.value).multiplyScalar(1.6));
    fogC.add(new THREE.Color(0.002, 0.0025, 0.004).multiplyScalar(U.uNight.value));
    U.uFogColor.value.copy(fogC);
    U.uSunScatter.value.setRGB(Math.max(0, toSun[0] - fog[0]), Math.max(0, toSun[1] - fog[1]), Math.max(0, toSun[2] - fog[2]))
      .multiplyScalar(0.45 * (1 - overcast));
    // extinction from visibility (Koschmieder), a little lighter than life so the far campus stays legible
    U.uFogDensity.value = 1.25 / Math.max(vis, 400) + 0.00002 + w.precipMmH * 0.00004;

    // exposure follows the light, like an eye adapting
    // exposure from the light falling on open ground (direct sun plus the sky dome), like an eye adapting,
    // but only partly: night must still look like night
    const lum = (c: { r: number; g: number; b: number }) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
    const skyLum = 0.2126 * (zen[0] + zenM[0]) + 0.7152 * (zen[1] + zenM[1]) + 0.0722 * (zen[2] + zenM[2]);
    const deck = lum(this.skyU.uCloudAmb.value as THREE.Color) * 0.6 + lum(this.skyU.uCloudSun.value as THREE.Color) * 0.06;
    const E = lum(U.uSunColor.value) * Math.max(U.uLightDir.value.y, 0) * (1 - overcast * 0.9) + Math.PI * lerp(skyLum, deck, overcast) + 0.004;
    U.uExposure.value = Math.min(8, Math.max(0.3, 3.1 / Math.pow(E, 0.72)));

    // keep the dome on the camera
    this.dome.position.copy(camera.position);
    this.skyU.uCamAlt.value = Math.max(2, camera.position.y);
    this.skyU.uCamXZ.value.set(camera.position.x, 0, camera.position.z);

    const now = performance.now();
    const moved = Math.abs(altDeg - this.lastSunAlt) > 0.15;
    if (force || moved || now - this.lastCube > 2000) {
      this.baseCam.update(this.renderer, this.baseScene);
      this.envCam.update(this.renderer, this.envScene);
      this.lastCube = now;
      this.lastSunAlt = altDeg;
      if (force || moved || now - this.lastEnv > 6000) {
        this.envRT = this.pmrem.fromCubemap(this.envCube.texture, this.envRT as unknown as THREE.WebGLCubeRenderTarget);
        this.scene.environment = this.envRT.texture;
        this.lastEnv = now;
      }
    }
  }
}
