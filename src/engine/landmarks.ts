import * as THREE from 'three';
import type { Building, CampusDoc } from '../data/campus.ts';
import type { Surface } from './ground.ts';
import { patchMaterial } from './shared.ts';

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
const M = {
  glass: 1, alu: 2, wood: 3, timber: 4, panel: 5, louvre: 6, yellow: 7, recess: 8, door: 9, pavers: 10,
  white: 11, rollup: 12, finGlass: 13, light: 14, darkMetal: 15,
} as const;

type Wall = number | [number, number];

/** Places boxes and text along the walls of one building. */
export class Kit {
  private pos: number[] = []; private nrm: number[] = []; private uv: number[] = []; private mat: number[] = [];
  readonly texts: THREE.Mesh[] = [];
  readonly ring: number[];
  readonly ccw: boolean;

  constructor(readonly b: Building, readonly surface: Surface) {
    this.ring = b.r[0];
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
  box(i: Wall, u0: number, u1: number, h0: number, h1: number, o0: number, o1: number, mat: number, tilt = 0, base = this.b.g) {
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
  text(i: Wall, label: string, u: number, h: number, height: number, o: number, style: 'steel' | 'sign', base = this.b.g) {
    const e = this.edge(i);
    const cv = document.createElement('canvas');
    const ctx = cv.getContext('2d')!;
    const px = 96;
    ctx.font = `600 ${px}px "Helvetica Neue", Arial, sans-serif`;
    const tw = ctx.measureText(label).width;
    cv.width = Math.ceil(tw + px * 0.4); cv.height = Math.ceil(px * 1.3);
    ctx.font = `600 ${px}px "Helvetica Neue", Arial, sans-serif`;
    ctx.textBaseline = 'middle';
    ctx.fillStyle = style === 'steel' ? '#d9dadb' : '#141414';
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
function detailMaterial() {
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
        else { c = vec3(0.17, 0.18, 0.19); dRough = 0.5; dMetal = 0.6; }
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
  edges: { 6: FX_BLANK, 7: FX_BLANK, 8: FX_BLANK, 9: FX_BLANK, 20: FX_RIBBON, 16: FX_FINS, 15: FX_BLANK },
  build(k) {
    const top = k.b.y - k.b.g;           // main roof, above the base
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
    // ---- the courtyard side of the south wing (edge 16): the glass stair slot with its door at the corner
    k.box(16, 24.0, 26.4, 0, top + 0.2, -0.2, 0.18, M.glass);
    k.box(16, 24.2, 26.2, 0, 2.6, 0.18, 0.22, M.door);
    // ---- the south wing's east end (edge 15, 14.5 m): grey metal-panel cladding with a projecting box window
    k.box(15, -0.1, 14.6, 0.3, top + 0.1, 0, 0.14, M.panel);
    k.box(15, 5.2, 8.6, 5.6, 8.4, 0.14, 0.85, M.alu);
    k.box(15, 5.35, 8.45, 5.75, 8.25, 0.85, 0.88, M.glass);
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

export const LANDMARK_SPECS: LandmarkSpec[] = [NEW_CS];

export function landmarkFor(b: Building): LandmarkSpec | undefined {
  return b.n ? LANDMARK_SPECS.find((s) => s.match.test(b.n!)) : undefined;
}

/** Builds every landmark's pieces into one mesh (plus its lettering). */
export function buildLandmarks(doc: CampusDoc, surface: Surface) {
  const group = new THREE.Group();
  group.name = 'landmarks';
  const mat = detailMaterial();
  for (const b of doc.buildings) {
    const spec = landmarkFor(b);
    if (!spec?.build) continue;
    const k = new Kit(b, surface);
    spec.build(k);
    const mesh = new THREE.Mesh(k.geometry(), mat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh, ...k.texts);
  }
  return group;
}
