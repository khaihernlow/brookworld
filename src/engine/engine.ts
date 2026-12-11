import * as THREE from 'three';
import type { Building, CampusDoc, Heightfield, Trees } from '../data/campus.ts';
import { skyAt, localClock } from '../astro.ts';
import { CENTER, TZ } from '../geo.ts';
import { season, type WeatherReport } from '../live/weather.ts';
import { buildBuildings, type BuildingChunk } from './buildings.ts';
import { buildLandmarks, landmarkAreas } from './landmarks.ts';
import { buildFurniture, furnitureAreas } from './furniture.ts';
import { MapControls } from './controls.ts';
import { buildGround, buildMarkings, buildWater, type Surface } from './ground.ts';
import { Post } from './post.ts';
import { Precipitation } from './precip.ts';
import { U, patchMaterial, smooth } from './shared.ts';
import { SkySystem } from './sky.ts';
import { TreeSystem } from './trees.ts';

export interface Tier {
  name: 'high' | 'medium' | 'low';
  pixelRatio: number; shadowSize: number; ao: 'full' | 'half' | 'off';
  meshRes: number; maskRes: number; treeNear: number; treeKeep: number; precip: number; envSize: number;
}

/** How much this device can do, judged from its GPU, screen and pointer; the frame loop refines the resolution. */
export function detectTier(renderer: THREE.WebGLRenderer): Tier {
  const gl = renderer.getContext();
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  const gpu = (dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) as string;
  const coarse = matchMedia('(pointer: coarse)').matches;
  const small = Math.min(screen.width, screen.height) < 820;
  const mobileGpu = /Mali|Adreno|PowerVR|Apple GPU|Apple M\d|SwiftShader|llvmpipe/i.test(gpu) && coarse;
  const weak = /Intel|UHD|Iris|SwiftShader|llvmpipe|Mali-G[0-5]|Adreno \(TM\) [0-5]/i.test(gpu);
  const q = new URLSearchParams(location.search).get('q');
  const name: Tier['name'] = q === 'low' || q === 'medium' || q === 'high' ? q : (coarse && small) || mobileGpu ? 'low' : weak ? 'medium' : 'high';
  const dpr = window.devicePixelRatio || 1;
  if (name === 'high') return { name, pixelRatio: Math.min(dpr, 2), shadowSize: 4096, ao: 'full', meshRes: 4, maskRes: 1, treeNear: 170, treeKeep: 1, precip: 9000, envSize: 64 };
  if (name === 'medium') return { name, pixelRatio: Math.min(dpr, 1.5), shadowSize: 2048, ao: 'half', meshRes: 4, maskRes: 1.25, treeNear: 130, treeKeep: 1, precip: 6000, envSize: 48 };
  return { name, pixelRatio: Math.min(dpr, 2) * 0.75, shadowSize: 2048, ao: 'off', meshRes: 6, maskRes: 2, treeNear: 85, treeKeep: 0.55, precip: 3000, envSize: 32 };
}

export interface Pick { building: Building; point: THREE.Vector3 }

/** Something live drawn in the world (buses, trains): updated every frame before rendering. */
export interface LiveLayer { update(dt: number, camera: THREE.PerspectiveCamera, viewDist: number): void }

export class Engine {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly controls: MapControls;
  readonly tier: Tier;
  readonly surface: Surface;
  private sky: SkySystem;
  private post: Post;
  private trees: TreeSystem;
  private precip: Precipitation;
  private chunks: BuildingChunk[];
  private lampMesh: THREE.InstancedMesh;
  private lastT = performance.now();
  private lastSim = 0;
  private renderScale = 1;
  private frameTimes: number[] = [];
  private lastAdapt = 0;
  private shadowDirty = true;
  private fitC = new THREE.Vector3(1e9, 0, 0);
  private fitHalf = 0;
  private lastLight = new THREE.Vector3();
  simMs = Date.now();
  /** When set, the sun, sky and lit windows follow this moment instead of simMs (time of day turned off). */
  lightMs: number | null = null;
  weather: WeatherReport | null = null;
  /** Runs first each frame: sets simMs and weather; returns true after a time jump. */
  onBeforeFrame?: (dt: number) => boolean;
  onFrame?: (dt: number) => void;
  readonly layers: LiveLayer[] = [];
  fps = 60;

  constructor(private canvas: HTMLCanvasElement, private doc: CampusDoc, ground: Heightfield, trees: Trees, furniture: { k: string; x: number; z: number; [tag: string]: unknown }[] = []) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance', stencil: false, depth: true, alpha: false });
    this.tier = detectTier(this.renderer);
    this.renderer.setPixelRatio(this.tier.pixelRatio);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.shadowMap.autoUpdate = false;

    const portrait = innerHeight > innerWidth;
    this.camera = new THREE.PerspectiveCamera(portrait ? 58 : 42, innerWidth / innerHeight, 0.5, 40000);

    const aniso = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
    // paved courtyards of modelled landmarks join the ground's surfaces
    const tmpSurface = { at: (x: number, z: number) => ground.at(x, z) } as unknown as Surface;
    doc.areas.push(...landmarkAreas(doc, tmpSurface), ...furnitureAreas(doc));
    const g = buildGround(doc, ground, { meshRes: this.tier.meshRes, maskRes: this.tier.maskRes, anisotropy: aniso });
    this.surface = g.surface;
    this.scene.add(g.group);
    this.scene.add(buildMarkings(doc, this.surface));
    this.scene.add(buildWater(doc));
    const b = buildBuildings(doc, this.surface);
    this.chunks = b.chunks;
    this.scene.add(b.group);
    const doors = furniture.filter((f) => f.k === 'entrance').map((f) => ({ x: f.x, z: f.z, tags: f as unknown as Record<string, string> }));
    this.scene.add(buildLandmarks(doc, this.surface, doors));
    this.scene.add(buildFurniture(doc, this.surface, furniture));
    this.trees = new TreeSystem(trees, this.surface, { nearDist: this.tier.treeNear, keep: this.tier.treeKeep, extent: doc.extent, detail: this.tier.name === 'high' ? 4 : 3, capacity: 3500 });
    this.scene.add(this.trees.group);
    this.lampMesh = this.buildLamps(g.lamps);
    this.scene.add(this.lampMesh);
    this.precip = new Precipitation(this.tier.precip);
    this.scene.add(this.precip.group);

    this.sky = new SkySystem(this.renderer, this.scene, this.tier.envSize);
    const sh = this.sky.sun.shadow;
    sh.mapSize.set(this.tier.shadowSize, this.tier.shadowSize);
    sh.bias = -0.0004;
    sh.normalBias = 0.5;
    sh.radius = 2;
    sh.camera.near = 10;
    sh.camera.far = 6000;

    this.controls = new MapControls(this.camera, canvas, (x, z) => this.surface.at(x, z));
    const [x0, x1, z0, z1] = doc.extent;
    this.controls.bounds = { x0: x0 + 50, x1: x1 - 50, z0: z0 + 50, z1: z1 - 50 };

    this.post = new Post(this.renderer, this.scene, this.camera, { ao: this.tier.ao, bloom: true, smaa: true });
    this.resize();
    addEventListener('resize', () => this.resize());
    this.renderer.compile(this.scene, this.camera);
  }

  /**
   * Campus lamp posts, as photographed around Roth Pond: a concrete footing, a white round pole, a milky
   * cylindrical lamp with a flat white cap. Only the lamp glows.
   */
  private buildLamps(lamps: [number, number][]) {
    const parts: THREE.BufferGeometry[] = [];
    const add = (g: THREE.BufferGeometry, color: string, glow: number) => {
      const c = new THREE.Color(color), n = g.attributes.position.count;
      const col = new Float32Array(n * 3), k = new Float32Array(n).fill(glow);
      for (let i = 0; i < n; i++) col.set([c.r, c.g, c.b], i * 3);
      g.setAttribute('color', new THREE.BufferAttribute(col, 3));
      g.setAttribute('aHead', new THREE.BufferAttribute(k, 1));
      g.deleteAttribute('uv');
      parts.push(g.index ? g.toNonIndexed() : g);
    };
    add(new THREE.BoxGeometry(0.5, 0.25, 0.5).translate(0, 0.08, 0), '#a39d93', 0);                  // footing
    add(new THREE.CylinderGeometry(0.11, 0.13, 0.35, 10).translate(0, 0.35, 0), '#d8d8d4', 0);       // base collar
    add(new THREE.CylinderGeometry(0.06, 0.07, 4.4, 10).translate(0, 2.55, 0), '#e2e2de', 0);        // pole
    add(new THREE.CylinderGeometry(0.15, 0.15, 0.05, 14).translate(0, 4.75, 0), '#d0d0cc', 0);       // collar under the lamp
    add(new THREE.CylinderGeometry(0.17, 0.15, 0.42, 16).translate(0, 4.99, 0), '#f4f1e8', 1);       // lamp housing
    add(new THREE.CylinderGeometry(0.3, 0.33, 0.07, 18).translate(0, 5.24, 0), '#ececea', 0);        // cap
    add(new THREE.CylinderGeometry(0.03, 0.05, 0.12, 8).translate(0, 5.33, 0), '#d6d6d2', 0);        // finial
    const geo = new THREE.BufferGeometry();
    for (const name of ['position', 'normal', 'color', 'aHead']) {
      const arrs = parts.map((g) => g.getAttribute(name).array as Float32Array);
      const size = parts[0].getAttribute(name).itemSize;
      const total = arrs.reduce((t, a) => t + a.length, 0), m = new Float32Array(total);
      let o = 0;
      for (const a of arrs) { m.set(a, o); o += a.length; }
      geo.setAttribute(name, new THREE.BufferAttribute(m, size));
    }
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.1 });
    patchMaterial(mat, {
      vertexHeader: 'attribute float aHead; varying float vHead;',
      vertexBegin: 'vHead = aHead;',
      fragmentHeader: 'varying float vHead;',
      emissive: 'totalEmissiveRadiance += vec3(1.0, 0.9, 0.76) * vHead * (0.04 + uLamps * 2.2);',
    }, 'lamp');
    const m = new THREE.InstancedMesh(geo, mat, lamps.length);
    const mtx = new THREE.Matrix4();
    lamps.forEach(([x, z], i) => { mtx.makeTranslation(x, this.surface.at(x, z), z); m.setMatrixAt(i, mtx); });
    m.computeBoundingSphere();
    m.castShadow = true;
    return m;
  }

  resize() {
    const w = innerWidth, h = innerHeight;
    this.camera.aspect = w / h;
    this.camera.fov = h > w ? 58 : 42;
    this.camera.updateProjectionMatrix();
    this.renderer.setPixelRatio(this.tier.pixelRatio * this.renderScale);
    this.renderer.setSize(w, h, false);
    this.canvas.style.width = w + 'px';
    this.canvas.style.height = h + 'px';
    this.post.setSize(w, h);
    this.shadowDirty = true;
  }

  /** Building under a screen point, if any. */
  pick(cx: number, cy: number): Pick | null {
    const r = this.canvas.getBoundingClientRect();
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(((cx - r.left) / r.width) * 2 - 1, -((cy - r.top) / r.height) * 2 + 1), this.camera);
    const hits = ray.intersectObjects(this.chunks.map((c) => c.mesh), false);
    if (!hits.length || hits[0].faceIndex === undefined) return null;
    const c = this.chunks.find((k) => k.mesh === hits[0].object)!;
    const bi = c.owners[hits[0].faceIndex!];
    return { building: this.doc.buildings[bi], point: hits[0].point };
  }

  /**
   * Fits the sun's shadow box to what the camera sees, snapped to texels so edges do not crawl. The box is made a
   * little larger than needed and kept while the view stays inside it, so the shadow map is re-rendered only when
   * the view leaves it, the light moves, or the near trees change: not every frame of a pan. Returns true if refit.
   */
  private fitShadow(force: boolean) {
    const light = this.sky.sun;
    const t = this.controls.cur;
    const want = THREE.MathUtils.clamp(t.dist * 0.9, 70, 900);
    // look a little ahead of the target, toward where the camera is looking
    const ahead = new THREE.Vector3(t.tx, t.ty, t.tz).add(new THREE.Vector3(Math.sin(t.az), 0, -Math.cos(t.az)).multiplyScalar(want * 0.35));
    const ratio = want / (this.fitHalf / 1.2);
    if (!force && ahead.distanceTo(this.fitC) < this.fitHalf * 0.16 && ratio > 0.8 && ratio < 1.2) return false;
    this.fitC.copy(ahead);
    const half = (this.fitHalf = want * 1.2);
    const sc = light.shadow.camera as THREE.OrthographicCamera;
    sc.left = -half; sc.right = half; sc.top = half; sc.bottom = -half;
    sc.updateProjectionMatrix();
    const dir = U.uLightDir.value;
    const center = ahead.clone();
    // snap in light space
    const texel = (2 * half) / light.shadow.mapSize.x;
    const lz = dir.clone().normalize();
    const lx = new THREE.Vector3(0, 1, 0).cross(lz).normalize();
    if (lx.lengthSq() < 1e-6) lx.set(1, 0, 0);
    const ly = lz.clone().cross(lx);
    const u = Math.round(center.dot(lx) / texel) * texel, v = Math.round(center.dot(ly) / texel) * texel, w = center.dot(lz);
    center.copy(lx.multiplyScalar(u)).add(ly.multiplyScalar(v)).add(lz.clone().multiplyScalar(w));
    light.target.position.copy(center);
    light.position.copy(center).addScaledVector(dir, 3000);
    light.target.updateMatrixWorld();
    light.updateMatrixWorld();
    light.shadow.normalBias = texel * 0.9;
    return true;
  }

  /** One frame. A time jump re-renders the light probes at once. */
  frame() {
    const nowT = performance.now();
    const dt = Math.min(0.1, (nowT - this.lastT) / 1000);
    this.lastT = nowT;
    const jumped = this.onBeforeFrame?.(dt) ?? false;
    U.uTime.value += dt;
    const simDt = this.lastSim ? (this.simMs - this.lastSim) / 1000 : 0;
    this.lastSim = this.simMs;
    const jump = jumped || Math.abs(simDt) > 120;

    this.controls.update(dt);
    const tLight = this.lightMs ?? this.simMs;
    const sky = skyAt(tLight, CENTER.lat, CENTER.lon);
    const clockL = localClock(tLight, TZ);
    U.uHour.value = clockL.hour;
    const s = season(clockL.doy);
    U.uLeaf.value = s.leaf;
    U.uAutumn.value = s.autumn;

    const w = this.weather;
    if (w) {
      const wetSum = (w as WeatherReport & { wetSum?: number }).wetSum ?? 0;
      const target = Math.min(1, Math.max(w.precipMmH > 0.05 && w.tempC > 0 ? 0.6 + w.precipMmH * 0.15 : 0, wetSum * 0.5));
      U.uWet.value += (target - U.uWet.value) * (jump ? 1 : Math.min(1, dt * 0.5));
      const snowT = smooth(0.0, 0.06, w.snowDepthM) * (w.tempC < 3 ? 1 : 0.7);
      U.uSnow.value += (snowT - U.uSnow.value) * (jump ? 1 : Math.min(1, dt * 0.3));
      this.sky.update(sky, w, this.camera, Math.abs(simDt) < 3600 ? simDt : 0, jump);
      this.precip.update(this.camera, w.precipMmH, w.snowfallCmH, w.tempC, w.thunder, dt, U.uSunColor.value);
    }
    const treesChanged = this.trees.update(this.camera);
    for (const l of this.layers) l.update(dt, this.camera, this.controls.cur.dist);

    // shadows: re-rendered only when the view leaves the shadow box, the light moves or the near trees change
    // (buses, the one thing that moves, carry their own soft shadow)
    const lightMoved = this.lastLight.distanceToSquared(U.uLightDir.value) > 1e-7;
    if (this.fitShadow(lightMoved || this.shadowDirty || treesChanged)) {
      this.renderer.shadowMap.needsUpdate = true;
      this.shadowDirty = false;
      this.lastLight.copy(U.uLightDir.value);
    }
    // by day the white poles are only flecks from afar; at night their lit heads carry further
    this.lampMesh.visible = this.controls.cur.dist < (U.uLamps.value > 0.2 ? 1600 : 380);

    this.post.render(dt);
    this.onFrame?.(dt);
    this.adapt(dt);
  }

  /** Holds the frame rate by trading internal resolution, a little at a time. */
  private adapt(dt: number) {
    this.frameTimes.push(dt);
    if (this.frameTimes.length > 90) this.frameTimes.shift();
    const now = performance.now();
    if (now - this.lastAdapt < 1500 || this.frameTimes.length < 60) return;
    const avg = this.frameTimes.reduce((a, b) => a + b, 0) / this.frameTimes.length;
    this.fps = 1 / avg;
    const prev = this.renderScale;
    if (avg > 1 / 40) this.renderScale = Math.max(0.5, this.renderScale - 0.1);
    else if (avg < 1 / 58 && this.renderScale < 1) this.renderScale = Math.min(1, this.renderScale + 0.05);
    if (prev !== this.renderScale) { this.resize(); this.frameTimes.length = 0; }
    this.lastAdapt = now;
  }

  start() {
    const loop = () => {
      this.frame();
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }
}
