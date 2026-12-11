import * as THREE from 'three';
import type { Building, CampusDoc } from '../data/campus.ts';
import type { Surface } from './ground.ts';
import { patchMaterial } from './shared.ts';
import { faces } from './faces.ts';

/**
 * Landmarks: buildings modelled from photographs, beyond what the facade shader can say. Each landmark keeps its
 * measured form (OpenStreetMap footprint, LiDAR heights) and adds architectural pieces placed along named walls of
 * that footprint: an entrance tower, a cantilevered roof, louvers, cladding, a loading dock, lettering.
 *
 * Walls are addressed as (edge index of the footprint's outer ring, distance along it, height, distance out from it),
 * so a piece stays on its wall if the footprint is re-baked with small changes.
 */

// facade flags per wall edge, read by the building shader (buildings.ts)
export const FX_FINS = 1;      // white vertical fins between window bays
export const FX_RIBBON = 2;    // a ground floor of wide windows
export const FX_BLANK = 4;     // no windows (the wall is clad by a landmark piece)

export interface LandmarkSpec {
  match: RegExp;
  style: number;                         // facade style for its walls (buildings.ts S_*)
  partStyle?: number;                    // facade style for its taller parts
  wall: string;
  roof: string;
  floor: number;
  edges: Record<number, number>;         // edge index -> FX_* flags
  build?: (k: Kit) => void;
}

// materials of the detail mesh (attribute aMat)
export const M = {
  glass: 1, alu: 2, wood: 3, timber: 4, panel: 5, louvre: 6, yellow: 7, recess: 8, door: 9, pavers: 10,
  white: 11, rollup: 12, finGlass: 13, light: 14, darkMetal: 15, pane: 16, brick: 17, coping: 18, bin: 19, recycle: 20,
  railing: 21, red: 22, brownDoor: 23, brownMetal: 24, concrete: 25,
  benchSteel: 26, woodSlat: 27, maroon: 28, shelterRed: 29, roofPanel: 30, signBlack: 31, stone: 32, bark: 33,
  cream: 34, pink: 35, signBlue: 36,
} as const;

type Wall = number | [number, number];

/** Places boxes and text along the walls of one building. */
export class Kit {
  private pos: number[] = []; private nrm: number[] = []; private uv: number[] = []; private mat: number[] = [];
  readonly texts: THREE.Mesh[] = [];
  readonly ring: number[];
  /** OpenStreetMap doors on this building's outline (local frame). */
  doors: { x: number; z: number; tags: Record<string, string> }[] = [];
  readonly ccw: boolean;

  /** The building's base, as the walls use it: just below the lowest ground along the outline. */
  readonly g: number;

  constructor(readonly b: Building, readonly surface: Surface) {
    this.ring = b.r[0];
    let g = b.g;
    for (const r of b.r) for (let i = 0; i < r.length; i += 2) g = Math.min(g, surface.at(r[i], r[i + 1]) - 0.3);
    this.g = g;
    let a = 0;
    const r = this.ring, n = r.length / 2;
    for (let i = 0; i < n; i++) { const j = (i + 1) % n; a += r[2 * i] * r[2 * j + 1] - r[2 * j] * r[2 * i + 1]; }
    this.ccw = a > 0;
  }

  /** The frame of a wall: start point, direction along it, outward normal, length. A wall is a ring edge, or a
   *  run of edges [first, last] taken as one straight wall (a face with a slight kink in the footprint). */
  edge(w: Wall) {
    const r = this.ring, n = r.length / 2;
    const i = Array.isArray(w) ? w[0] : w, j = ((Array.isArray(w) ? w[1] : w) + 1) % n;
    const a = new THREE.Vector3(r[2 * i], 0, r[2 * i + 1]);
    const b = new THREE.Vector3(r[2 * j], 0, r[2 * j + 1]);
    const d = b.clone().sub(a);
    const len = d.length();
    d.divideScalar(len);
    const out = new THREE.Vector3(d.z, 0, -d.x);
    if (!this.ccw) out.negate();
    // which way is out: away from the footprint (the shoelace sign of a ring in x,z is mirrored, so test it)
    const mid = a.clone().addScaledVector(d, len / 2).addScaledVector(out, 0.5);
    if (this.inside(mid.x, mid.z)) out.negate();
    return { a, d, out, len };
  }

  private inside(x: number, z: number) {
    const r = this.ring, n = r.length / 2;
    let c = false;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const xi = r[2 * i], zi = r[2 * i + 1], xj = r[2 * j], zj = r[2 * j + 1];
      if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) c = !c;
    }
    return c;
  }

  /** The ring edge nearest a point, and how far along it the point falls. */
  nearest(x: number, z: number): { i: number; u: number; d: number } {
    const r = this.ring, n = r.length / 2;
    let best = { i: 0, u: 0, d: Infinity };
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const ax = r[2 * i], az = r[2 * i + 1], vx = r[2 * j] - ax, vz = r[2 * j + 1] - az;
      const l2 = vx * vx + vz * vz || 1, t = Math.max(0, Math.min(1, ((x - ax) * vx + (z - az) * vz) / l2));
      const d = Math.hypot(x - ax - vx * t, z - az - vz * t);
      if (d < best.d) best = { i, u: t * Math.sqrt(l2), d };
    }
    return best;
  }

  /** Grey pipe railing from (u0, h0) to (u1, h1) at distance o out from wall i: posts, a top rail and a mid rail. */
  railing(i: Wall, u0: number, u1: number, o: number, h0: number, h1: number) {
    const n = Math.max(1, Math.ceil(Math.abs(u1 - u0) / 1.4));
    for (let s = 0; s < n; s++) {
      const a = u0 + ((u1 - u0) * s) / n, b = u0 + ((u1 - u0) * (s + 1)) / n;
      const ha = h0 + ((h1 - h0) * s) / n, hb = h0 + ((h1 - h0) * (s + 1)) / n;
      const lo = Math.min(a, b), hi = Math.max(a, b), hm = (ha + hb) / 2;
      this.box(i, lo, hi, hm + 0.98, hm + 1.04, o - 0.025, o + 0.025, M.railing);
      this.box(i, lo, hi, hm + 0.48, hm + 0.52, o - 0.02, o + 0.02, M.railing);
      this.box(i, a - 0.025, a + 0.025, ha, ha + 1.04, o - 0.025, o + 0.025, M.railing);
    }
    this.box(i, u1 - 0.025, u1 + 0.025, h1, h1 + 1.04, o - 0.025, o + 0.025, M.railing);
  }

  /** The same, running out from the wall at u (stair sides). */
  railingOut(i: Wall, u: number, o0: number, o1: number, h0: number, h1: number) {
    const n = Math.max(1, Math.ceil(Math.abs(o1 - o0) / 1.2));
    for (let s = 0; s < n; s++) {
      const a = o0 + ((o1 - o0) * s) / n, b = o0 + ((o1 - o0) * (s + 1)) / n;
      const ha = h0 + ((h1 - h0) * s) / n, hb = h0 + ((h1 - h0) * (s + 1)) / n, hm = (ha + hb) / 2;
      this.box(i, u - 0.025, u + 0.025, hm + 0.98, hm + 1.04, Math.min(a, b), Math.max(a, b), M.railing);
      this.box(i, u - 0.025, u + 0.025, ha, ha + 1.04, a - 0.025, a + 0.025, M.railing);
    }
  }

  /**
   * A Roth Quad main entrance (photographed at Mount and Hendrix): a raised concrete landing with six steps out
   * front, a long ramp along the facade, grey pipe railings, a glass storefront under a red fascia with the hall's
   * name in white, a wave bike rack.
   */
  mainEntrance(x: number, z: number, name: string) {
    const { i, u: uc } = this.nearest(x, z);
    const gy = this.groundAt(i, uc, 4) - this.g;
    const top = gy + 1.05;
    this.box(i, uc - 5.2, uc + 4.2, gy - 0.4, top, 0, 3.0, M.concrete);
    for (let s = 0; s < 6; s++) this.box(i, uc - 0.6, uc + 3.6, gy - 0.4, top - (s + 1) * 0.175, 3.0 + s * 0.36, 3.36 + s * 0.36, M.concrete);
    for (let j = 0; j < 8; j++) {
      const a = uc - 5.2 - (j + 1) * 1.3, b = uc - 5.2 - j * 1.3;
      this.box(i, a, b, gy - 0.4, top - (top - gy) * ((j + 1) / 8), 0.4, 2.0, M.concrete);
    }
    this.railing(i, uc - 15.6, uc - 5.2, 2.05, gy, top);
    this.railing(i, uc - 15.6, uc - 5.2, 0.4, gy, top);
    this.railing(i, uc + 3.6, uc + 4.2, 3.0, top, top);
    this.railingOut(i, uc - 0.6, 3.0, 5.2, top, gy);
    this.railingOut(i, uc + 3.6, 3.0, 5.2, top, gy);
    this.railingOut(i, uc + 1.5, 3.0, 5.2, top, gy);
    // glass storefront and the red fascia with the name
    this.box(i, uc - 4.6, uc + 3.6, top, top + 2.45, 0, 0.06, M.door);
    this.box(i, uc - 6.2, uc + 5.2, top + 2.5, top + 3.6, 0, 1.7, M.red);
    this.box(i, uc - 6.15, uc + 5.15, top + 2.45, top + 2.5, 0.05, 1.65, M.white);
    this.text(i, name, uc - 0.5, top + 2.8, 0.42, 1.71, 'white');
    // a wave bike rack in front, to the right of the steps
    for (let w = 0; w < 5; w++) {
      const u = uc + 5.0 + w * 0.6;
      this.post(i, u, 4.0, 0.03, 0.85, M.railing);
      this.post(i, u + 0.3, 4.0, 0.03, 0.85, M.railing);
    }
    this.box(i, uc + 5.0, uc + 7.7, this.groundAt(i, uc + 6, 4) - this.g + 0.82, this.groundAt(i, uc + 6, 4) - this.g + 0.87, 3.97, 4.03, M.railing);
  }

  /** A side door in a concrete stair tower: a dark brown door with a small brown metal canopy and a pad. */
  stairDoor(x: number, z: number) {
    const { i, u: uc } = this.nearest(x, z);
    const gy = this.groundAt(i, uc, 1) - this.g;
    this.box(i, uc - 0.95, uc + 0.95, gy, gy + 2.45, 0, 0.05, M.brownDoor);
    this.box(i, uc - 1.4, uc + 1.4, gy + 2.6, gy + 2.78, 0, 1.25, M.brownMetal);
    this.box(i, uc - 1.4, uc + 1.4, gy - 0.3, gy + 0.05, 0, 1.6, M.concrete);
  }

  /** Height of the ground at a point on a wall (u along it, o out from it). */
  groundAt(i: Wall, u: number, o = 0) {
    const e = this.edge(i);
    const p = e.a.clone().addScaledVector(e.d, u).addScaledVector(e.out, o);
    return this.surface.at(p.x, p.z);
  }

  /**
   * A box against wall i: from u0 to u1 along it, h0 to h1 above the building's base, o0 to o1 out from it.
   * `tilt` (radians) leans it about the wall's direction (a roof sloping up toward the outside, for one).
   */
  box(i: Wall, u0: number, u1: number, h0: number, h1: number, o0: number, o1: number, mat: number, tilt = 0, base = this.g) {
    const e = this.edge(i);
    const w = Math.abs(u1 - u0), h = Math.abs(h1 - h0), dp = Math.abs(o1 - o0);
    if (w < 1e-3 || h < 1e-3 || dp < 1e-3) return;
    const g = new THREE.BoxGeometry(w, h, dp).toNonIndexed();
    // texture coordinates in metres, so patterns keep their size on any face
    const uv = g.attributes.uv as THREE.BufferAttribute;
    const nr = g.attributes.normal as THREE.BufferAttribute;
    for (let k = 0; k < uv.count; k++) {
      const ax = Math.abs(nr.getX(k)), ay = Math.abs(nr.getY(k));
      const sx = ax > 0.5 ? dp : w, sy = ay > 0.5 ? dp : h;
      uv.setXY(k, uv.getX(k) * sx, uv.getY(k) * sy);
    }
    const y = new THREE.Vector3(0, 1, 0);
    const z = e.out.clone();
    const x = new THREE.Vector3().crossVectors(y, z);
    const basis = new THREE.Matrix4().makeBasis(x, y, z);
    const lean = new THREE.Matrix4().makeRotationX(-tilt);
    const c = e.a.clone().addScaledVector(e.d, (u0 + u1) / 2).addScaledVector(e.out, (o0 + o1) / 2);
    c.y = base + (h0 + h1) / 2;
    g.applyMatrix4(lean);
    g.applyMatrix4(basis);
    g.translate(c.x, c.y, c.z);
    this.add(g, mat);
  }

  /**
   * A window on wall i: glass set just in front of the wall, a white frame, `cols` lites across divided by
   * mullions, transoms at the given fractions of its height, and a white sill.
   */
  window(i: Wall, u0: number, u1: number, h0: number, h1: number, cols = 1, rows: number[] = [], sill = true) {
    const f = 0.07, m = 0.05;
    this.box(i, u0, u1, h0, h1, 0.0, 0.035, M.pane);
    this.box(i, u0, u1, h0, h0 + f, 0.0, 0.08, M.white);
    this.box(i, u0, u1, h1 - f, h1, 0.0, 0.08, M.white);
    this.box(i, u0, u0 + f, h0, h1, 0.0, 0.08, M.white);
    this.box(i, u1 - f, u1, h0, h1, 0.0, 0.08, M.white);
    for (let c = 1; c < cols; c++) { const u = u0 + ((u1 - u0) * c) / cols; this.box(i, u - m / 2, u + m / 2, h0, h1, 0.0, 0.07, M.white); }
    for (const r of rows) { const h = h0 + (h1 - h0) * r; this.box(i, u0, u1, h - m / 2, h + m / 2, 0.0, 0.07, M.white); }
    if (sill) this.box(i, u0 - 0.06, u1 + 0.06, h0 - 0.12, h0, 0.0, 0.14, M.white);
  }

  /** A low wall along points (x, z) of the local frame, standing on the ground (planters), with an optional cap. */
  curvedWall(pts: [number, number][], height: number, thick: number, mat: number, cap?: number) {
    for (let s = 0; s + 1 < pts.length; s++) {
      const [ax, az] = pts[s], [bx, bz] = pts[s + 1];
      const len = Math.hypot(bx - ax, bz - az);
      if (len < 0.01) continue;
      const g0 = this.surface.at((ax + bx) / 2, (az + bz) / 2);
      const make = (h0: number, h1: number, t: number, m: number) => {
        const g = new THREE.BoxGeometry(len + 0.02, h1 - h0, t).toNonIndexed();
        const uv = g.attributes.uv as THREE.BufferAttribute, nr = g.attributes.normal as THREE.BufferAttribute;
        for (let k = 0; k < uv.count; k++) {
          const sx = Math.abs(nr.getX(k)) > 0.5 ? t : len, sy = Math.abs(nr.getY(k)) > 0.5 ? t : h1 - h0;
          uv.setXY(k, uv.getX(k) * sx, uv.getY(k) * sy);
        }
        g.rotateY(-Math.atan2(bz - az, bx - ax));
        g.translate((ax + bx) / 2, g0 + (h0 + h1) / 2, (az + bz) / 2);
        this.add(g, m);
      };
      make(-0.3, height, thick, mat);
      if (cap !== undefined) make(height, height + 0.1, thick + 0.08, cap);
    }
  }

  /** A point on wall i, in the local frame. */
  at(i: Wall, u: number, o: number): [number, number] {
    const e = this.edge(i);
    const p = e.a.clone().addScaledVector(e.d, u).addScaledVector(e.out, o);
    return [p.x, p.z];
  }

  /** An upright cylinder (bollards, posts) at (u, o) of wall i, standing on the ground. */
  post(i: Wall, u: number, o: number, r: number, h: number, mat: number) {
    const e = this.edge(i);
    const p = e.a.clone().addScaledVector(e.d, u).addScaledVector(e.out, o);
    const g = new THREE.CylinderGeometry(r, r, h, 10).toNonIndexed();
    g.translate(p.x, this.surface.at(p.x, p.z) + h / 2, p.z);
    this.add(g, mat);
  }

  private add(g: THREE.BufferGeometry, mat: number) {
    const p = g.attributes.position as THREE.BufferAttribute, n = g.attributes.normal as THREE.BufferAttribute, uv = g.attributes.uv as THREE.BufferAttribute;
    for (let k = 0; k < p.count; k++) {
      this.pos.push(p.getX(k), p.getY(k), p.getZ(k));
      this.nrm.push(n.getX(k), n.getY(k), n.getZ(k));
      this.uv.push(uv ? uv.getX(k) : 0, uv ? uv.getY(k) : 0);
      this.mat.push(mat);
    }
  }

  /** Lettering on wall i, centred at u, its baseline at h; `style` 'steel' for letters on brick, 'sign' for a fascia. */
  text(i: Wall, label: string, u: number, h: number, height: number, o: number, style: 'steel' | 'sign' | 'white', base = this.g) {
    const e = this.edge(i);
    const cv = document.createElement('canvas');
    const ctx = cv.getContext('2d')!;
    const px = 96;
    ctx.font = `600 ${px}px "Helvetica Neue", Arial, sans-serif`;
    const tw = ctx.measureText(label).width;
    cv.width = Math.ceil(tw + px * 0.4); cv.height = Math.ceil(px * 1.3);
    ctx.font = `600 ${px}px "Helvetica Neue", Arial, sans-serif`;
    ctx.textBaseline = 'middle';
    ctx.fillStyle = style === 'steel' ? '#d9dadb' : style === 'white' ? '#f4f2ee' : '#141414';
    ctx.fillText(label, px * 0.2, cv.height / 2);
    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    const width = (cv.width / cv.height) * height;
    const mat = new THREE.MeshStandardMaterial({ map: tex, transparent: true, alphaTest: 0.35, roughness: style === 'steel' ? 0.35 : 0.6, metalness: style === 'steel' ? 0.8 : 0 });
    patchMaterial(mat, {}, 'landmark-text');
    const g = new THREE.PlaneGeometry(width, height);
    const z = e.out.clone(), y = new THREE.Vector3(0, 1, 0), x = new THREE.Vector3().crossVectors(y, z);
    g.applyMatrix4(new THREE.Matrix4().makeBasis(x, y, z));
    const c = e.a.clone().addScaledVector(e.d, u).addScaledVector(e.out, o);
    g.translate(c.x, base + h + height / 2, c.z);
    const mesh = new THREE.Mesh(g, mat);
    mesh.receiveShadow = true;
    this.texts.push(mesh);
  }

  geometry() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nrm, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setAttribute('aMat', new THREE.Float32BufferAttribute(this.mat, 1));
    g.computeBoundingSphere();
    return g;
  }
}

/** The look of every detail material, in one shader. */
export function detailMaterial() {
  const m = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.6, metalness: 0 });
  patchMaterial(m, {
    vertexHeader: 'attribute float aMat; varying float vMat; varying vec2 vMuv;',
    vertexBegin: 'vMat = aMat; vMuv = uv;',
    fragmentHeader: /* glsl */ `
      varying float vMat; varying vec2 vMuv;
      uniform float uHour;
      float dRough = 0.6, dMetal = 0.0; vec3 dEmit = vec3(0.0);
      float line(float v, float period, float w) { float f = abs(fract(v / period + 0.5) - 0.5) * period; return 1.0 - smoothstep(w, w + fwidth(v) * 1.5 + 0.002, f); }`,
    fragmentColor: /* glsl */ `
      {
        float id = vMat; vec2 q = vMuv;
        float nn = bwNoise(vBwWorld.xz * 2.0 + vBwWorld.y * 1.3);
        vec3 c = vec3(0.5);
        vec3 aluC = vec3(0.36, 0.37, 0.38);
        if (id < 1.5) {
          // glass curtain wall: blue-grey glass in an aluminium grid
          float grid = max(line(q.x, 1.5, 0.022), line(q.y, 1.25, 0.022));
          c = mix(vec3(0.07, 0.09, 0.105), aluC, grid);
          dRough = mix(0.04, 0.35, grid); dMetal = mix(0.0, 0.85, grid);
          dEmit = vec3(1.0, 0.88, 0.7) * (1.0 - grid) * uLamps * 0.35 * step(0.35, bwHash(floor(q / vec2(1.5, 1.25)) + 3.0));
        } else if (id < 2.5) { c = aluC * (0.95 + 0.08 * nn); dRough = 0.35; dMetal = 0.85; }
        else if (id < 3.5) {
          // the cantilevered roof's soffit: dark stained wood boards
          float board = line(q.x, 0.14, 0.004);
          c = vec3(0.16, 0.11, 0.075) * (0.85 + 0.25 * bwNoise(vec2(q.x * 8.0, q.y * 0.6))) * (1.0 - board * 0.35);
          dRough = 0.7;
        }
        else if (id < 4.5) { c = vec3(0.24, 0.17, 0.11) * (0.8 + 0.3 * bwNoise(vec2(q.x * 3.0, q.y * 20.0))); dRough = 0.85; }
        else if (id < 5.5) {
          // rainscreen metal panels with open joints
          float j = max(line(q.x, 1.2, 0.012), line(q.y, 0.6, 0.012));
          c = vec3(0.52, 0.53, 0.54) * (0.96 + 0.06 * bwHash(floor(q / vec2(1.2, 0.6)))) * (1.0 - j * 0.6);
          dRough = 0.45; dMetal = 0.6;
        }
        else if (id < 6.5) { float rib = line(q.y, 0.1, 0.02); c = vec3(0.45, 0.46, 0.47) * (1.0 - rib * 0.45); dRough = 0.5; dMetal = 0.6; }
        else if (id < 7.5) { c = vec3(0.75, 0.55, 0.02); dRough = 0.4; }
        else if (id < 8.5) { c = vec3(0.03, 0.03, 0.032); dRough = 0.9; }
        else if (id < 9.5) {
          // glass doors: aluminium frames, lit lobby behind
          float fr = max(line(q.x, 1.3, 0.06), line(q.y, 2.6, 0.08));
          c = mix(vec3(0.035, 0.038, 0.04), aluC * 1.3, fr);
          dRough = mix(0.05, 0.35, fr); dMetal = mix(0.0, 0.8, fr);
          dEmit = vec3(1.0, 0.85, 0.62) * (1.0 - fr) * (0.012 + uLamps * 0.5);
        }
        else if (id < 10.5) {
          // concrete pavers, running bond
          vec2 pq = q / vec2(0.2, 0.1); pq.x += step(1.0, mod(floor(pq.y), 2.0)) * 0.5;
          float jt = line(pq.x * 0.2, 0.2, 0.004) + line(q.y, 0.1, 0.004);
          c = vec3(0.4, 0.38, 0.35) * (0.9 + 0.15 * bwHash(floor(pq))) * (1.0 - min(jt, 1.0) * 0.3);
          dRough = 0.85;
        }
        else if (id < 11.5) { c = vec3(0.78, 0.78, 0.76); dRough = 0.4; }
        else if (id < 12.5) { float rib = line(q.y, 0.08, 0.008); c = vec3(0.5, 0.51, 0.52) * (1.0 - rib * 0.4); dRough = 0.45; dMetal = 0.5; }
        else if (id < 13.5) {
          // the entrance tower: glass with deep horizontal aluminium fins
          float fin = line(q.y, 0.75, 0.028);
          float mull = line(q.x, 1.6, 0.018);
          // the fins cast a soft band of shade on the glass below each one
          float shade = smoothstep(0.0, 0.25, fract(q.y / 0.75)) * 0.35 + 0.65;
          c = mix(vec3(0.075, 0.095, 0.11) * shade, aluC * 1.1, max(fin, mull));
          dRough = mix(0.05, 0.3, max(fin, mull)); dMetal = mix(0.0, 0.85, max(fin, mull));
          dEmit = vec3(1.0, 0.9, 0.75) * (1.0 - max(fin, mull)) * uLamps * 0.5;
        }
        else if (id < 14.5) { c = vec3(0.9); dEmit = vec3(1.0, 0.95, 0.85) * (0.4 + uLamps * 4.0); }
        else if (id < 15.5) { c = vec3(0.17, 0.18, 0.19); dRough = 0.5; dMetal = 0.6; }
        else if (id < 16.5) {
          // a window pane: dark, glossy, catching the sky; some blinds down; lit after dark by who is in
          float hh = bwHash(floor(vBwWorld.xz * 0.7) + floor(vBwWorld.y / 3.0) * 7.3);
          c = mix(vec3(0.045, 0.06, 0.07), vec3(0.42, 0.42, 0.4), step(0.72, hh) * 0.8);
          dRough = mix(0.04, 0.7, step(0.72, hh));
          dEmit = vec3(0.95, 0.95, 0.92) * step(hh, 0.55) * uLamps * 0.8;
        }
        else if (id < 17.5) {
          // brick, running bond, light mortar
          vec2 bc = vec2(q.x / 0.205, q.y / 0.068); bc.x += step(1.0, mod(floor(bc.y), 2.0)) * 0.5;
          vec2 bf = abs(fract(bc) - 0.5);
          float mo = smoothstep(0.42, 0.48, max(bf.x, bf.y));
          c = vec3(0.3, 0.11, 0.065) * (0.85 + 0.3 * bwHash(floor(bc))) * (1.0 + mo * 0.7);
          dRough = 0.9;
        }
        else if (id < 18.5) { c = vec3(0.42, 0.4, 0.37) * (0.9 + 0.15 * nn); dRough = 0.85; }
        else if (id < 19.5) { float sl = line(q.x, 0.06, 0.012); c = vec3(0.025, 0.027, 0.028) * (1.0 + sl); dRough = 0.5; dMetal = 0.4; }
        else if (id < 20.5) { float sl = line(q.x, 0.06, 0.012); c = vec3(0.03, 0.1, 0.32) * (1.0 + sl * 0.5); dRough = 0.45; dMetal = 0.3; }
        else if (id < 21.5) { c = vec3(0.22, 0.26, 0.31); dRough = 0.45; dMetal = 0.55; }
        else if (id < 22.5) { c = vec3(0.3, 0.008, 0.016) * (0.95 + 0.08 * nn); dRough = 0.35; dMetal = 0.25; }
        else if (id < 23.5) { float pane = step(0.25, q.x) * step(q.x, 0.7) * step(1.4, q.y) * step(q.y, 2.1); c = mix(vec3(0.05, 0.035, 0.03), vec3(0.04, 0.05, 0.055), pane); dRough = mix(0.5, 0.05, pane); }
        else if (id < 24.5) { c = vec3(0.13, 0.08, 0.06); dRough = 0.5; dMetal = 0.5; }
        else if (id > 25.5 && id < 26.5) { c = vec3(0.075, 0.095, 0.09); dRough = 0.45; dMetal = 0.5; }
        else if (id > 26.5 && id < 27.5) { float gr = bwNoise(vec2(q.x * 30.0, q.y * 2.0)); c = vec3(0.32, 0.29, 0.25) * (0.75 + 0.35 * gr); dRough = 0.9; }
        else if (id > 27.5 && id < 28.5) { c = vec3(0.17, 0.02, 0.04); dRough = 0.45; dMetal = 0.4; }
        else if (id > 28.5 && id < 29.5) { c = vec3(0.32, 0.01, 0.02); dRough = 0.4; dMetal = 0.45; }
        else if (id > 29.5 && id < 30.5) { c = vec3(0.62, 0.64, 0.62) * (0.85 + 0.2 * nn); dRough = 0.3; }
        else if (id > 30.5 && id < 31.5) { c = vec3(0.018, 0.018, 0.02); dRough = 0.4; dMetal = 0.2; }
        else if (id > 31.5 && id < 32.5) { c = vec3(0.36, 0.33, 0.28) * (0.7 + 0.45 * bwNoise(vBwWorld.xz * 6.0 + vBwWorld.y * 5.0)); dRough = 0.85; }
        else if (id > 32.5 && id < 33.5) { c = vec3(0.09, 0.08, 0.07); dRough = 0.9; }
        else if (id > 33.5 && id < 34.5) { c = vec3(0.62, 0.59, 0.5) * (0.88 + 0.16 * bwNoise(vBwWorld.xz * 3.0 + vBwWorld.y * 2.0)); dRough = 0.85; }
        else if (id > 34.5 && id < 35.5) { c = vec3(0.6, 0.16, 0.24); dRough = 0.45; dMetal = 0.3; }
        else if (id > 35.5 && id < 36.5) { c = vec3(0.02, 0.06, 0.4); dRough = 0.4; }
        else { float bd = line(q.x, 0.3, 0.012) * smoothstep(40.0, 6.0, length(vBwWorld - cameraPosition)); c = vec3(0.36, 0.33, 0.28) * (0.85 + 0.2 * nn) * (1.0 - bd * 0.12); dRough = 0.9; }
        // snow settles on anything level; rain darkens
        diffuseColor.rgb = c * mix(1.0, 0.85, uWet);
      }`,
    afterRoughness: 'roughnessFactor = dRough;',
    emissive: 'totalEmissiveRadiance += dEmit;',
  }, 'landmark-detail');
  // metalness is set per pixel too
  const prev = m.onBeforeCompile;
  m.onBeforeCompile = (sh, r) => {
    prev(sh, r);
    sh.fragmentShader = sh.fragmentShader.replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor = dMetal;');
  };
  return m;
}

// ------------------------------------------------------------------------------------------------ the landmarks

/**
 * New Computer Science (opened 2006), from photographs taken 2026-12-10. Orange-red brick with white-framed
 * windows; a glass entrance tower with horizontal fins under a huge cantilevered roof with a wood soffit, a grey
 * canopy with the name over glass doors, a timber pergola beside it; a band of aluminium sunshades and steel letters
 * on the east (courtyard) side; glass stair slots between brick masses; grey metal-panel cladding with a box window
 * on the south wing's east end; a loading dock with roll-up doors, yellow bollards and a louvred screen enclosure on
 * the west; a louvred mechanical penthouse on the roof.
 */
const NEW_CS: LandmarkSpec = {
  match: /^New Computer Science$/i,
  style: 7, partStyle: 8, wall: '#a4553a', roof: '#6d6e70', floor: 4.4,
  // the south block (edges 6-9) is the glass entrance tower facing Roth Pond; its walls are clad below
  // walls laid out piece by piece from photographs are blank to the shader
  edges: { 6: FX_BLANK, 7: FX_BLANK, 8: FX_BLANK, 9: FX_BLANK, 15: FX_BLANK, 16: FX_BLANK, 17: FX_BLANK, 18: FX_BLANK, 19: FX_BLANK, 20: FX_BLANK },
  build(k) {
    const top = k.b.y - k.g;           // main roof, above the base
    // ---- the entrance tower: the block on the south side, facing Roth Pond. Its south face is edges 7-8
    // (9.5 m); it reaches 8.2 m back into the building. Glass with horizontal fins on all three faces, taller
    // than the brick wings, under a cantilevered roof that reaches out over the entrance toward the pond.
    const S: [number, number] = [7, 8];
    const W = k.edge(S).len;
    const towerTop = top + 3.6;
    k.box(S, -0.18, W + 0.18, 0, towerTop, -8.4, 0.18, M.finGlass);
    k.box(S, -0.3, W + 0.3, towerTop, towerTop + 0.25, -8.5, 0.3, M.alu);
    const slope = 0.12;
    k.box(S, -1.8, W + 1.8, towerTop + 0.25, towerTop + 0.45, -10.0, 6.5, M.alu, slope);
    k.box(S, -1.75, W + 1.75, towerTop + 0.05, towerTop + 0.25, -9.9, 6.4, M.wood, slope);
    // the grey canopy with the name, over two pairs of glass doors with grey piers either side
    const C0 = 1.4, C1 = W - 1.4;
    k.box(S, C0, C1, 3.2, 3.9, 0.18, 2.4, M.alu);
    k.box(S, C0 + 0.1, C1 - 0.1, 3.18, 3.2, 0.28, 2.3, M.white);
    k.box(S, C0 + 1.4, C0 + 1.8, 3.16, 3.18, 1.0, 1.4, M.light);
    k.box(S, C1 - 1.8, C1 - 1.4, 3.16, 3.18, 1.0, 1.4, M.light);
    k.text(S, 'NEW COMPUTER SCIENCE', (C0 + C1) / 2, 3.38, 0.34, 2.42, 'sign');
    k.box(S, C0 + 0.55, C1 - 0.55, 0, 2.7, 0.18, 0.24, M.door);
    k.box(S, C0, C0 + 0.55, 0, 3.2, 0.18, 0.4, M.panel);
    k.box(S, C1 - 0.55, C1, 0, 3.2, 0.18, 0.4, M.panel);
    const gy = k.groundAt(S, W / 2, 3) - k.b.g;
    k.box(S, C0 - 0.6, C1 + 0.6, gy - 0.1, gy + 0.04, 0.18, 4.8, M.pavers);
    // ---- the timber pergola on the west wing's south face, left of the tower (edge 5, 13.9 m)
    const P = k.edge(5).len;
    for (let u = 0.6; u < P - 0.3; u += 1.75) {
      k.box(5, u, u + 0.22, 4.2, 8.2, 0, 0.32, M.timber);
      k.box(5, u, u + 0.22, 7.9, 8.25, 0, 2.6, M.timber);
    }
    for (let o = 0.5; o < 2.6; o += 0.42) k.box(5, 0.2, P - 0.2, 8.25, 8.36, o, o + 0.09, M.timber);
    // ---- the west side, facing Circle Road (edge 0, 57.4 m, running north to south): aluminium sunshades over
    // the second floor in front of a light panel band, the name in steel letters, and a full-height glass stair slot
    k.box(0, 3.0, 30.0, 8.85, 11.0, 0, 0.06, M.panel);
    for (const h of [9.35, 9.85, 10.35]) k.box(0, 3.0, 30.0, h, h + 0.05, 0.12, 0.95, M.alu, -0.08);
    for (let u = 3.1; u < 30.1; u += 3.6) k.box(0, u, u + 0.08, 9.2, 10.6, 0.06, 0.95, M.alu);
    k.text(0, 'NEW COMPUTER SCIENCE', 12.0, top - 1.75, 0.62, 0.05, 'steel');
    k.box(0, 31.0, 33.6, 0, top + 0.2, -0.2, 0.18, M.glass);
    // ================= the courtyard (photographs 120-129) =================
    // ---- east facade (edge 20, 49.3 m, running north from the notch): a ground floor of wide white-framed
    // windows under a white band; four-pane windows above, each with a thin white rod beside it; two projecting
    // full-height glass bays
    const bays: [number, number][] = [[16.0, 17.9], [32.5, 34.4]];
    const inBay = (u0: number, u1: number) => bays.some(([b0, b1]) => u1 > b0 - 0.3 && u0 < b1 + 0.3);
    for (const [b0, b1] of bays) {
      k.box(20, b0, b1, 0, top - 0.3, 0, 0.65, M.glass);
      k.box(20, b0 - 0.05, b1 + 0.05, top - 0.3, top - 0.1, 0, 0.7, M.alu);
    }
    for (let u = 1.0; u + 2.9 <= 48.4; u += 3.05) if (!inBay(u, u + 2.9)) k.window(20, u, u + 2.9, 0.7, 3.0, 2, [0.78], false);
    k.box(20, 0.8, 48.5, 0.56, 0.7, 0, 0.12, M.white);
    for (const [s0, s1] of [[0.8, 15.7], [18.2, 32.2], [34.7, 48.5]] as [number, number][]) k.box(20, s0, s1, 3.05, 3.75, 0, 0.06, M.white);
    for (let u = 1.8; u + 1.7 <= 48; u += 3.2) {
      if (inBay(u, u + 1.7)) continue;
      k.window(20, u, u + 1.7, 5.0, 6.9, 2, [0.5]);
      k.window(20, u, u + 1.7, 9.4, 11.3, 2, [0.5]);
      k.box(20, u + 1.95, u + 2.0, 4.0, 12.6, 0, 0.06, M.white);
    }
    // ---- the notch where the wings meet (edges 17-19): the glass stair slot, its door facing the courtyard
    for (const e of [17, 18, 19]) k.box(e, -0.05, k.edge(e).len + 0.05, 0, top + 0.2, -0.05, 0.15, M.glass);
    k.box(17, 0.25, 1.55, 0, 2.4, 0.15, 0.2, M.door);
    // ---- the south wing's courtyard face (edge 16, 27.7 m, from its east end): wrap-around corner windows at the
    // east end; then tall narrow windows in two rows, each with its own white fin; blank brick above
    k.window(16, 0.25, 2.3, 0.8, 3.4, 1, [0.33, 0.66]);
    k.window(16, 0.25, 2.3, 5.2, 7.8, 1, [0.5]);
    for (let u = 4.2; u + 1.25 < 26.0; u += 3.4) {
      k.window(16, u, u + 1.25, 0.8, 3.2, 2, [0.4, 0.72]);
      k.window(16, u + 0.15, u + 1.1, 5.4, 7.4, 1, [0.55]);
      k.box(16, u + 1.45, u + 1.61, 0.5, 8.6, 0, 0.22, M.white);
    }
    // ---- the south wing's east end (edge 15, 14.5 m, from the south): grey metal-panel cladding with a projecting
    // box window; brick at the north end with the other half of the corner windows
    k.box(15, -0.1, 9.8, 0.3, top + 0.1, 0, 0.14, M.panel);
    k.box(15, 4.0, 7.4, 5.6, 8.4, 0.14, 0.85, M.alu);
    k.box(15, 4.15, 7.25, 5.75, 8.25, 0.85, 0.88, M.glass);
    k.window(15, 12.2, 14.25, 0.8, 3.4, 1, [0.33, 0.66]);
    k.window(15, 12.2, 14.25, 5.2, 7.8, 1, [0.5]);
    // ---- the courtyard: a curved brick planter wall with a concrete cap in front of the planting bed along the
    // east facade, a round tree bed in the pavers, and the blue and black bins by the stair door
    const curve: [number, number][] = [];
    for (let u = 4; u <= 44; u += 1.5) curve.push(k.at(20, u, 7.0 + 1.3 * Math.sin(((u - 4) / 40) * Math.PI)));
    k.curvedWall(curve, 0.55, 0.3, M.brick, M.coping);
    const ring: [number, number][] = [];
    const [cx, cz] = k.at(20, 24, 12.5);
    for (let t = 0; t <= 24; t++) ring.push([cx + Math.cos((t / 24) * Math.PI * 2) * 2.1, cz + Math.sin((t / 24) * Math.PI * 2) * 2.1]);
    k.curvedWall(ring, 0.3, 0.25, M.coping);
    k.post(20, 1.4, 2.3, 0.3, 0.95, M.recycle);
    k.post(20, 2.15, 2.3, 0.3, 0.95, M.bin);
    // ---- the north end, facing the parking lot (edge 22, 15.6 m): the loading dock under the brick
    k.box(22, 1.5, 13.5, 0, 4.4, 0, 0.05, M.recess);
    k.box(22, 1.3, 13.7, 4.4, 4.75, 0, 0.6, M.darkMetal);
    k.box(22, 2.5, 6.0, 0, 3.4, 0.05, 0.09, M.rollup);
    k.box(22, 7.5, 11.0, 0, 3.4, 0.05, 0.09, M.rollup);
    k.box(22, 11.9, 12.9, 0, 2.2, 0.05, 0.09, M.panel);
    for (const u of [2.2, 6.7, 7.3, 11.4]) k.post(22, u, 1.3, 0.11, 1.15, M.yellow);
    // the louvred screen-wall enclosure beside the dock, in front of the north wall's west part (edge 24)
    const sg = k.groundAt(24, 5, 3) - k.b.g;
    k.box(24, 0.4, 0.55, sg, sg + 2.8, 0, 7.0, M.louvre);
    k.box(24, 9.1, 9.25, sg, sg + 2.8, 0, 7.0, M.louvre);
    k.box(24, 0.4, 9.25, sg, sg + 2.8, 6.85, 7.0, M.louvre);
  },
};

/**
 * The Roth Quad dorms (Mount, Hendrix, Gershwin, Whitman, Cardozo), from photographs taken 2026-12-10. Their facades
 * are the building shader's Roth style; here: the main entrances with the hall's name (Mount's door is mapped; Hendrix
 * is the same design, so its entrance is in the same corner) and a stair-tower door at every mapped door.
 */
const MAIN_DOORS: Record<string, { at: [number, number]; name: string }> = {
  'Mount College': { at: [-122, 265], name: 'MOUNT HALL' },
  'Hendrix College': { at: [-4, 242], name: 'HENDRIX HALL' },
};

const ROTH: LandmarkSpec = {
  match: /^(Mount|Hendrix|Gershwin|Whitman|Cardozo) College$/i,
  style: 6, wall: '#b8ab98', roof: '#5a5b5e', floor: 3.0,
  edges: {},
  build(k) {
    // the facade's relief, as the photographs show it: a thick slab band over the recessed plinth, a projecting
    // concrete spandrel band at each floor and a deep fascia, all set forward of the window ribbons; full-height
    // piers at the ends of the long faces. Heights match the facade shader's layout (buildings.ts, style 6).
    const top = k.b.y - k.g;
    const plinth = 1.75, slab = 0.55, fasc = 1.05;
    const nF = Math.max(2, Math.floor((top - plinth - slab - fasc) / 2.9 + 0.4));
    const fh = (top - plinth - slab - fasc) / nF;
    for (const f of faces(k.ring)) {
      if (f.L <= 6) continue;
      for (const e of f.edges) {
        const L = k.edge(e).len;
        if (L < 0.8) continue;
        k.box(e, 0, L, plinth, plinth + slab, 0, 0.3, M.concrete);
        for (let fl = 1; fl < nF; fl++) {
          const h = plinth + slab + fl * fh - fh * 0.32;
          k.box(e, 0, L, h, h + fh * 0.32, 0, 0.18, M.concrete);
        }
        k.box(e, 0, L, top - fasc, top, 0, 0.24, M.concrete);
        k.box(e, -0.02, L + 0.02, top - 0.05, top + 0.08, 0, 0.3, M.brownMetal);
      }
      if (f.L > 12) {
        const pw = Math.min(2.3, f.L * 0.12);
        const first = f.edges[0], last = f.edges[f.edges.length - 1];
        k.box(first, 0, Math.min(pw, k.edge(first).len), plinth, top, 0, 0.35, M.concrete);
        const ll = k.edge(last).len;
        k.box(last, Math.max(0, ll - pw), ll, plinth, top, 0, 0.35, M.concrete);
      }
    }
    const main = MAIN_DOORS[k.b.n ?? ''];
    if (main) k.mainEntrance(main.at[0], main.at[1], main.name);
    for (const d of k.doors) {
      if (main && Math.hypot(d.x - main.at[0], d.z - main.at[1]) < 8) continue;
      k.stairDoor(d.x, d.z);
    }
  },
};

export const LANDMARK_SPECS: LandmarkSpec[] = [NEW_CS, ROTH];

/** Paved courtyards and the like, drawn into the ground layer (local-frame rings). */
const AREAS: { match: RegExp; areas: (k: Kit) => { k: string; r: number[] }[] }[] = [
  {
    match: /^(Mount|Hendrix) College$/i,
    areas: (k) => {
      const main = MAIN_DOORS[k.b.n ?? ''];
      if (!main) return [];
      const { i, u } = k.nearest(main.at[0], main.at[1]);
      return [{ k: 'parking', r: [...k.at(i, u - 17, 0.2), ...k.at(i, u + 9, 0.2), ...k.at(i, u + 9, 13), ...k.at(i, u - 17, 13)] }];
    },
  },
  {
    match: /^New Computer Science$/i,
    // the courtyard's pavers: up to the stair door and along the south wing, the planting bed left out
    areas: (k) => [{ k: 'plaza', r: [
      ...k.at(20, 44, 7.4), ...k.at(20, 4, 7.4), ...k.at(20, 4, 0.3), ...k.at(20, 0.3, 0.3),
      ...k.at(16, 26.6, 0.3), ...k.at(16, 0.8, 0.3), -17.5, 140.0, -17.5, 90.0,
    ] }],
  },
];

export function landmarkAreas(doc: CampusDoc, surface: Surface) {
  const out: { k: string; r: number[] }[] = [];
  for (const b of doc.buildings) {
    const a = b.n ? AREAS.find((x) => x.match.test(b.n!)) : undefined;
    if (a) out.push(...a.areas(new Kit(b, surface)));
  }
  return out;
}

export function landmarkFor(b: Building): LandmarkSpec | undefined {
  return b.n ? LANDMARK_SPECS.find((s) => s.match.test(b.n!)) : undefined;
}

/** Builds every landmark's pieces into one mesh (plus its lettering). */
export function buildLandmarks(doc: CampusDoc, surface: Surface, doors: { x: number; z: number; tags: Record<string, string> }[] = []) {
  const group = new THREE.Group();
  group.name = 'landmarks';
  const mat = detailMaterial();
  for (const b of doc.buildings) {
    const spec = landmarkFor(b);
    if (!spec?.build) continue;
    const k = new Kit(b, surface);
    k.doors = doors.filter((d) => k.nearest(d.x, d.z).d < 2.5);
    spec.build(k);
    const mesh = new THREE.Mesh(k.geometry(), mat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh, ...k.texts);
  }
  return group;
}
