import * as THREE from 'three';
import { U } from './shared.ts';

/**
 * Rain and snow in a box that travels with the camera. Each drop or flake falls in the vertex shader and wraps
 * around the box, so nothing is updated on the CPU. Streak length, speed and slant follow the wind.
 */
const VERT = /* glsl */ `
attribute vec3 seed;
attribute float end; // 0 top of the streak, 1 bottom (rain); unused for snow
uniform float uTime, uBox, uHeight, uFall, uSnowMode, uCount, uAmount;
uniform vec2 uWind;
uniform vec3 uCam;
varying float vA;
void main() {
  float idx = seed.z;
  float on = step(idx, uAmount);
  vec3 p;
  // fixed in the world, wrapped into the box about the camera
  vec2 drift = uWind * (uTime * (uSnowMode > 0.5 ? 0.6 : 0.25));
  if (uSnowMode > 0.5) drift += vec2(sin(uTime * 0.7 + seed.x * 40.0), cos(uTime * 0.6 + seed.y * 30.0)) * 0.6;
  vec2 base = vec2(seed.x, fract(seed.x * 7.13 + seed.y * 3.1)) * uBox + drift;
  vec2 lo = uCam.xz - uBox * 0.5;
  p.xz = lo + mod(base - lo, uBox);
  float ylo = uCam.y - uHeight * 0.5;
  p.y = ylo + mod(seed.y * uHeight - uTime * uFall - ylo, uHeight);
  // rain streaks: the bottom end lags behind along the fall direction
  vec3 vel = vec3(uWind.x * 0.25, -uFall, uWind.y * 0.25);
  p -= normalize(vel) * end * (uSnowMode > 0.5 ? 0.0 : 0.45 + uFall * 0.02);
  vec4 mv = viewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mv;
  float d = -mv.z;
  vA = on * smoothstep(0.5, 3.0, d) * (1.0 - smoothstep(uBox * 0.35, uBox * 0.5, d));
  gl_PointSize = uSnowMode > 0.5 ? clamp(180.0 / d, 1.0, 14.0) : 1.0;
}`;

const FRAG = /* glsl */ `
uniform float uSnowMode;
uniform vec3 uTint;
varying float vA;
void main() {
  float a = vA;
  if (uSnowMode > 0.5) {
    vec2 c = gl_PointCoord - 0.5;
    a *= smoothstep(0.5, 0.15, length(c));
  }
  if (a < 0.01) discard;
  gl_FragColor = vec4(uTint, a * (uSnowMode > 0.5 ? 0.9 : 0.35));
}`;

export class Precipitation {
  readonly group = new THREE.Group();
  private rain: THREE.LineSegments;
  private snow: THREE.Points;
  private ru: Record<string, THREE.IUniform>;
  private su: Record<string, THREE.IUniform>;
  private flashT = 0;
  private nextFlash = 0;

  constructor(count: number) {
    const mkU = (snow: number) => ({
      uTime: U.uTime, uWind: U.uWind, uBox: { value: 70 }, uHeight: { value: 40 }, uFall: { value: snow ? 1.2 : 9 },
      uSnowMode: { value: snow }, uCount: { value: count }, uAmount: { value: 0 }, uCam: { value: new THREE.Vector3() },
      uTint: { value: new THREE.Color(snow ? 0.9 : 0.6, snow ? 0.92 : 0.65, snow ? 0.95 : 0.7) },
    });
    this.ru = mkU(0);
    this.su = mkU(1);
    // rain: two vertices per drop
    const rs = new Float32Array(count * 2 * 3), re = new Float32Array(count * 2);
    for (let i = 0; i < count; i++) {
      const x = Math.random(), y = Math.random(), k = i / count;
      rs.set([x, y, k, x, y, k], i * 6);
      re[i * 2] = 0; re[i * 2 + 1] = 1;
    }
    const rg = new THREE.BufferGeometry();
    rg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(count * 6), 3));
    rg.setAttribute('seed', new THREE.BufferAttribute(rs, 3));
    rg.setAttribute('end', new THREE.BufferAttribute(re, 1));
    const mat = (u: Record<string, THREE.IUniform>) => new THREE.ShaderMaterial({
      vertexShader: VERT, fragmentShader: FRAG, uniforms: u, transparent: true, depthWrite: false,
    });
    this.rain = new THREE.LineSegments(rg, mat(this.ru));
    this.rain.frustumCulled = false;
    const ss = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) ss.set([Math.random(), Math.random(), i / count], i * 3);
    const sg = new THREE.BufferGeometry();
    sg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(count * 3), 3));
    sg.setAttribute('seed', new THREE.BufferAttribute(ss, 3));
    sg.setAttribute('end', new THREE.BufferAttribute(new Float32Array(count), 1));
    this.snow = new THREE.Points(sg, mat(this.su));
    this.snow.frustumCulled = false;
    this.group.add(this.rain, this.snow);
    this.rain.renderOrder = this.snow.renderOrder = 5;
  }

  update(camera: THREE.Camera, rainMmH: number, snowCmH: number, tempC: number, thunder: boolean, dt: number, light: THREE.Color) {
    const isSnow = snowCmH > 0.02 || (rainMmH > 0 && tempC < 0.5);
    const rate = isSnow ? Math.max(snowCmH * 2.5, rainMmH) : rainMmH;
    // only close to the ground: from high above, precipitation is haze
    const h = camera.position.y;
    const near = 1 - THREE.MathUtils.smoothstep(h, 250, 700);
    const amt = Math.min(1, Math.sqrt(rate / 8)) * near;
    this.ru.uAmount.value = isSnow ? 0 : amt;
    this.su.uAmount.value = isSnow ? amt : 0;
    this.ru.uCam.value.copy(camera.position);
    this.su.uCam.value.copy(camera.position);
    this.rain.visible = !isSnow && amt > 0.001;
    this.snow.visible = isSnow && amt > 0.001;
    // drops are lit by whatever lights the scene
    const l = Math.min(1, (light.r + light.g + light.b) / 6 + U.uLamps.value * 0.15 + 0.05);
    (this.ru.uTint.value as THREE.Color).setRGB(0.55 * l + 0.04, 0.6 * l + 0.045, 0.66 * l + 0.05);
    (this.su.uTint.value as THREE.Color).setRGB(0.9 * l + 0.08, 0.92 * l + 0.08, 0.95 * l + 0.09);
    // lightning: random strikes while a thunderstorm is reported
    this.flashT = Math.max(0, this.flashT - dt * 3.5);
    if (thunder) {
      this.nextFlash -= dt;
      if (this.nextFlash <= 0) {
        this.flashT = 1;
        this.nextFlash = 4 + Math.random() * 18;
      }
    }
    const flicker = this.flashT > 0 ? this.flashT * (0.6 + 0.4 * Math.sin(this.flashT * 40)) : 0;
    U.uFlash.value = flicker;
  }
}
