import * as THREE from 'three';
import type { CampusDoc } from '../data/campus.ts';
import type { Surface } from './ground.ts';
import { M, detailMaterial } from './landmarks.ts';
import { patchMaterial } from './shared.ts';

/**
 * Site furniture: benches, bins, bike shelters and racks, signs, boulders, as photographed around Roth Pond
 * (2026-12-10). Every kind is one small model, drawn as one instanced mesh, so a bench costs the same whether there
 * are three or three hundred. Positions come from OpenStreetMap where it maps them, and from the photographs
 * (GPS, what they show, the paths and the pond's outline) where it does not; those are listed in PLACED with the
 * photographs they come from.
 *
 * A model's frame: x along it, y up, +z the way it faces (a bench's seat), the origin on the ground at its centre.
 */

type Obj = { k: string; x: number; z: number; [tag: string]: unknown };

// ------------------------------------------------------------------------------------------- model building

class Model {
  pos: number[] = []; nrm: number[] = []; uv: number[] = []; mat: number[] = [];

  /** Appends a geometry (non-indexed, uv in metres) with one material. */
  add(g: THREE.BufferGeometry, mat: number) {
    const ng = g.index ? g.toNonIndexed() : g;
    const p = ng.attributes.position as THREE.BufferAttribute, n = ng.attributes.normal as THREE.BufferAttribute, uv = ng.attributes.uv as THREE.BufferAttribute | undefined;
    for (let k = 0; k < p.count; k++) {
      this.pos.push(p.getX(k), p.getY(k), p.getZ(k));
      this.nrm.push(n.getX(k), n.getY(k), n.getZ(k));
      this.uv.push(uv ? uv.getX(k) : 0, uv ? uv.getY(k) : 0);
      this.mat.push(mat);
    }
  }

  /** An axis-aligned box, w x h x d, centred at (x, y, z), turned `ry` about y. */
  box(x: number, y: number, z: number, w: number, h: number, d: number, mat: number, ry = 0) {
    const g = metreBox(w, h, d);
    if (ry) g.rotateY(ry);
    g.translate(x, y, z);
    this.add(g, mat);
  }

  /** A bar from a to b: `w` wide (across, kept level where it can be) and `t` thick. */
  bar(a: THREE.Vector3Like, b: THREE.Vector3Like, w: number, t: number, mat: number) {
    const A = new THREE.Vector3(a.x, a.y, a.z), B = new THREE.Vector3(b.x, b.y, b.z);
    const len = A.distanceTo(B);
    if (len < 1e-4) return;
    const g = metreBox(w, t, len);
    const dir = B.clone().sub(A).normalize();
    const up = Math.abs(dir.y) > 0.98 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0);
    const m = new THREE.Matrix4().lookAt(B, A, up);
    g.applyMatrix4(m);
    g.translate((A.x + B.x) / 2, (A.y + B.y) / 2, (A.z + B.z) / 2);
    this.add(g, mat);
  }

  /** An upright cylinder from y0 to y1 at (x, z), radius r (r1 at the top if given). */
  cyl(x: number, z: number, y0: number, y1: number, r: number, mat: number, seg = 12, r1 = r, open = false) {
    const h = y1 - y0;
    const g = new THREE.CylinderGeometry(r1, r, h, seg, 1, open).toNonIndexed();
    const uv = g.attributes.uv as THREE.BufferAttribute, nr = g.attributes.normal as THREE.BufferAttribute;
    for (let k = 0; k < uv.count; k++) {
      if (Math.abs(nr.getY(k)) > 0.9) uv.setXY(k, uv.getX(k) * 2 * r, uv.getY(k) * 2 * r);
      else uv.setXY(k, uv.getX(k) * 2 * Math.PI * r, uv.getY(k) * h);
    }
    g.translate(x, y0 + h / 2, z);
    this.add(g, mat);
  }

  /** A round pipe from a to b. */
  pipe(a: THREE.Vector3Like, b: THREE.Vector3Like, r: number, mat: number, seg = 8) {
    const A = new THREE.Vector3(a.x, a.y, a.z), B = new THREE.Vector3(b.x, b.y, b.z);
    const len = A.distanceTo(B);
    if (len < 1e-4) return;
    const g = new THREE.CylinderGeometry(r, r, len, seg, 1, true).toNonIndexed();
    g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), B.clone().sub(A).normalize()));
    g.translate((A.x + B.x) / 2, (A.y + B.y) / 2, (A.z + B.z) / 2);
    this.add(g, mat);
  }

  /** An inverted U of pipe in the x-y plane at z: legs from the ground up to `h`, a half circle of radius `r` on top. */
  hoop(x: number, z: number, r: number, h: number, pr: number, mat: number) {
    this.pipe({ x: x - r, y: 0, z }, { x: x - r, y: h, z }, pr, mat);
    this.pipe({ x: x + r, y: 0, z }, { x: x + r, y: h, z }, pr, mat);
    const g = new THREE.TorusGeometry(r, pr, 6, 10, Math.PI).toNonIndexed();
    g.translate(x, h, z);
    this.add(g, mat);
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

/** A box whose texture coordinates are in metres on every face. */
function metreBox(w: number, h: number, d: number) {
  const g = new THREE.BoxGeometry(w, h, d).toNonIndexed();
  const uv = g.attributes.uv as THREE.BufferAttribute, nr = g.attributes.normal as THREE.BufferAttribute;
  for (let k = 0; k < uv.count; k++) {
    const ax = Math.abs(nr.getX(k)), ay = Math.abs(nr.getY(k));
    uv.setXY(k, uv.getX(k) * (ax > 0.5 ? d : w), uv.getY(k) * (ay > 0.5 ? d : h));
  }
  return g;
}

// ------------------------------------------------------------------------------------------------ the models

/**
 * The pond benches (photographs 164-180): dark green-grey powder-coated steel, about 1.85 m long. Each of some two
 * dozen flat bars runs from a rolled front lip across the seat and bends up into the back; flat-bar end frames make
 * the legs and a looped armrest; a third frame without arms holds the middle. The same bench comes in maroon (by the
 * Hendrix entrance, 236) and pink (by the volleyball court, 253-254).
 */
function steelBench(mat: number) {
  const m = new Model();
  const L = 1.85, n = 24;
  const path: [number, number][] = [[0.29, 0.39], [0.26, 0.445], [-0.16, 0.445], [-0.25, 0.5], [-0.33, 0.87]];
  for (let i = 0; i < n; i++) {
    const x = -L / 2 + 0.05 + (i * (L - 0.1)) / (n - 1);
    for (let s = 0; s + 1 < path.length; s++) {
      m.bar({ x, y: path[s][1], z: path[s][0] }, { x, y: path[s + 1][1], z: path[s + 1][0] }, 0.045, 0.012, mat);
    }
  }
  for (const x of [-L / 2 + 0.01, L / 2 - 0.01]) {
    // armrest: from the back forward, rolling down over the front into the front leg
    m.bar({ x, y: 0.69, z: -0.29 }, { x, y: 0.67, z: 0.22 }, 0.016, 0.05, mat);
    m.bar({ x, y: 0.67, z: 0.22 }, { x, y: 0.6, z: 0.3 }, 0.016, 0.05, mat);
    m.bar({ x, y: 0.6, z: 0.3 }, { x, y: 0.0, z: 0.27 }, 0.016, 0.05, mat);
    m.bar({ x, y: 0.43, z: -0.12 }, { x, y: 0.0, z: -0.31 }, 0.016, 0.05, mat);
    m.bar({ x, y: 0.43, z: 0.28 }, { x, y: 0.43, z: -0.2 }, 0.016, 0.04, mat);
    m.bar({ x, y: 0.47, z: -0.24 }, { x, y: 0.69, z: -0.29 }, 0.016, 0.04, mat);
  }
  // the middle frame and the rails under the seat and behind the back
  m.bar({ x: 0, y: 0.43, z: 0.26 }, { x: 0, y: 0.0, z: 0.24 }, 0.016, 0.05, mat);
  m.bar({ x: 0, y: 0.43, z: -0.12 }, { x: 0, y: 0.0, z: -0.3 }, 0.016, 0.05, mat);
  m.box(0, 0.42, 0.2, L - 0.02, 0.025, 0.02, mat);
  m.box(0, 0.42, -0.12, L - 0.02, 0.025, 0.02, mat);
  m.box(0, 0.74, -0.31, L - 0.02, 0.025, 0.02, mat);
  return m.geometry();
}

/**
 * Weathered wooden benches on cast concrete supports by the pond path (193-201): three silvered boards to sit on,
 * two for the back, carried by three concrete end pieces that rise behind into back posts.
 */
function woodBench() {
  const m = new Model();
  const L = 2.4;
  for (const x of [-1.05, 0, 1.05]) {
    m.box(x, 0.21, 0.02, 0.12, 0.42, 0.44, M.concrete);
    m.bar({ x, y: 0.3, z: -0.22 }, { x, y: 0.86, z: -0.31 }, 0.12, 0.13, M.concrete);
    m.box(x, 0.02, 0.02, 0.2, 0.08, 0.5, M.concrete);
  }
  for (const z of [0.17, 0.0, -0.17]) m.box(0, 0.445, z, L, 0.045, 0.145, M.woodSlat);
  for (const y of [0.6, 0.78]) {
    const z = -0.22 - ((y - 0.3) / 0.56) * 0.09 + 0.075;
    m.bar({ x: -L / 2, y, z }, { x: L / 2, y, z }, 0.14, 0.04, M.woodSlat);
  }
  return m.geometry();
}

/**
 * The backless benches of the oak plaza south of New Computer Science (151, 154): a long top of brown hardwood
 * slats on two grey steel trestles.
 */
function plazaBench() {
  const m = new Model();
  const L = 2.4, n = 9;
  for (let i = 0; i < n; i++) m.box(0, 0.45, -0.33 + (i * 0.66) / (n - 1), L, 0.04, 0.068, M.timber);
  for (const x of [-0.78, 0.78]) {
    m.box(x, 0.415, 0, 0.07, 0.03, 0.7, M.darkMetal);
    m.box(x, 0.21, 0, 0.06, 0.4, 0.12, M.darkMetal);
    m.box(x, 0.015, 0, 0.09, 0.03, 0.56, M.darkMetal);
  }
  m.box(0, 0.38, 0, 1.56, 0.05, 0.05, M.darkMetal);
  return m.geometry();
}

/** A round slatted litter bin, about 0.6 m across and 0.95 m tall, with a dark lid around the opening. */
function bin(m: Model, x: number, z: number, mat: number) {
  m.cyl(x, z, 0.0, 0.9, 0.29, mat, 18, 0.3, true);
  m.cyl(x, z, 0.0, 0.88, 0.27, M.recess, 12, 0.28, true);
  m.cyl(x, z, 0.76, 0.92, 0.305, mat, 18);
  m.cyl(x, z, 0.92, 0.95, 0.3, M.darkMetal, 18, 0.22);
}
function binPair() {
  const m = new Model();
  bin(m, -0.34, 0, M.bin);
  bin(m, 0.34, 0, M.recycle);
  return m.geometry();
}
function binOne(mat: number) {
  const m = new Model();
  bin(m, 0, 0, mat);
  return m.geometry();
}

/**
 * The red bike shelter (203-212): two square red posts on a concrete pad hold an arched canopy, curving down at
 * front and back, of translucent panels on red ribs, with struts fanning out from each post head. A galvanised
 * serpentine rack stands under it.
 */
function bikeShelter() {
  const m = new Model();
  const L = 5.0, D = 2.0, posts = [-1.55, 1.55];
  const y = (z: number) => 2.82 - 0.12 * (z / D) ** 2 - 0.38 * (z / D) ** 6;
  const N = 10;
  for (let s = 0; s < N; s++) {
    const z0 = -D + (2 * D * s) / N, z1 = -D + (2 * D * (s + 1)) / N;
    const a = new THREE.Vector3(0, y(z0) + 0.05, z0), b = new THREE.Vector3(0, y(z1) + 0.05, z1);
    m.bar(a, b, L, 0.012, M.roofPanel);
    for (const x of [-2.45, -1.55, -0.52, 0.52, 1.55, 2.45]) m.bar({ x, y: y(z0), z: z0 }, { x, y: y(z1), z: z1 }, 0.05, 0.07, M.shelterRed);
  }
  for (const z of [-D, -D / 2, 0, D / 2, D]) m.box(0, y(z) - 0.02, z, L, 0.06, 0.06, M.shelterRed);
  for (const x of posts) {
    m.box(x, 1.25, 0, 0.14, 2.5, 0.14, M.shelterRed);
    m.box(x, 0.01, 0, 0.3, 0.02, 0.3, M.shelterRed);
    for (const z of [-1, 1]) {
      m.bar({ x, y: 2.15, z: 0 }, { x, y: y(z * 0.95), z: z * 0.95 }, 0.05, 0.05, M.shelterRed);
      m.bar({ x, y: 2.25, z: 0 }, { x, y: y(z * 1.75), z: z * 1.75 }, 0.05, 0.05, M.shelterRed);
    }
    for (const dx of [-1, 1]) m.bar({ x, y: 2.2, z: 0 }, { x: x + dx * 0.95, y: y(0), z: 0 }, 0.05, 0.05, M.shelterRed);
  }
  m.box(0, -0.04, 0, 5.6, 0.16, 4.4, M.concrete);
  for (let i = 0; i < 6; i++) m.hoop(-1.6 + i * 0.64, 0.45, 0.2, 0.62, 0.024, M.alu);
  return m.geometry();
}

/** A row of inverted-U bike stands (7, 13, 239). */
function uRacks() {
  const m = new Model();
  for (let i = 0; i < 4; i++) m.hoop(-1.35 + i * 0.9, 0, 0.27, 0.6, 0.026, M.railing);
  return m.geometry();
}

/**
 * The Roth Quad hall marker (182-183, 226-228, 256): a brushed aluminium post on a concrete pad, a black panel set
 * in each face with the hall's name running up it in white, "ROTH QUAD" small on the aluminium, and a blue line.
 */
function hallMarker() {
  const m = new Model();
  m.box(0, 0.05, 0, 0.95, 0.1, 0.7, M.concrete);
  m.box(0, 1.27, 0, 0.55, 2.34, 0.28, M.alu);
  for (const s of [-1, 1]) {
    m.box(0.075, 1.36, s * 0.142, 0.36, 1.9, 0.008, M.signBlack);
    m.box(-0.135, 1.27, s * 0.142, 0.018, 2.1, 0.008, M.signBlue);
  }
  return m.geometry();
}

/** A wayfinding sign (64, 157-160, 290): an aluminium post with "ROTH QUAD" up it and a black destination panel. */
function directorySign() {
  const m = new Model();
  m.box(0.35, 0.05, 0, 1.6, 0.1, 0.6, M.concrete);
  m.box(-0.2, 1.22, 0, 0.32, 2.24, 0.22, M.alu);
  m.box(0.55, 1.3, 0, 1.1, 1.55, 0.07, M.signBlack);
  m.box(0.55, 0.36, 0, 1.1, 0.4, 0.05, M.alu);
  return m.geometry();
}

/** The cream concrete column with a wide round cap, standing in the path junction west of the plaza (60, 157, 161). */
function column() {
  const m = new Model();
  m.cyl(0, 0, 0, 1.78, 0.5, M.cream, 24);
  m.cyl(0, 0, 1.78, 2.34, 1.02, M.cream, 32);
  return m.geometry();
}

/** A field boulder: a lumpy, flattened icosahedron (scaled and turned per instance). */
function boulder(seed: number) {
  const g = new THREE.IcosahedronGeometry(1, 1);
  const p = g.attributes.position as THREE.BufferAttribute;
  const h = (x: number, y: number, z: number) => {
    const s = Math.sin(x * 12.9898 + y * 78.233 + z * 37.719 + seed * 4.13) * 43758.5453;
    return s - Math.floor(s);
  };
  for (let k = 0; k < p.count; k++) {
    const x = p.getX(k), y = p.getY(k), z = p.getZ(k);
    const f = 0.78 + 0.32 * h(Math.round(x * 100), Math.round(y * 100), Math.round(z * 100));
    p.setXYZ(k, x * f * 1.15, Math.max(y * f * 0.68, -0.25), z * f * 0.95);
  }
  const ng = g.toNonIndexed();
  ng.computeVertexNormals();
  const uv = ng.attributes.uv as THREE.BufferAttribute;
  for (let k = 0; k < uv.count; k++) uv.setXY(k, uv.getX(k) * 3, uv.getY(k) * 2);
  const m = new Model();
  m.add(ng, M.stone);
  return m.geometry();
}

/** The memorial boulder in the bed by the pond (170), with a bronze plaque. */
function memorial() {
  const m = new Model();
  const b = boulder(7);
  b.scale(0.55, 0.62, 0.48);
  m.add(b, M.stone);
  const g = metreBox(0.3, 0.2, 0.015);
  g.rotateX(-0.6);
  g.translate(0, 0.27, 0.41);
  m.add(g, M.brownMetal);
  return m.geometry();
}

/** Sand volleyball net (249-252): two steel posts, white head and foot tapes and side bands. */
function volleyNet(len: number) {
  const m = new Model();
  for (const x of [-len / 2, len / 2]) m.cyl(x, 0, -0.3, 2.55, 0.05, M.alu, 10);
  const a = -len / 2 + 0.5, b = len / 2 - 0.5;
  m.box(0, 2.43, 0, b - a, 0.06, 0.01, M.white);
  m.box(0, 1.5, 0, b - a, 0.05, 0.01, M.white);
  for (const x of [a + 0.03, b - 0.03]) m.box(x, 1.97, 0, 0.05, 0.98, 0.01, M.white);
  // the mesh, as thin cords
  for (let x = a + 0.1; x < b; x += 0.1) m.box(x, 1.97, 0, 0.004, 0.9, 0.004, M.white);
  for (let y = 1.55; y < 2.42; y += 0.1) m.box(0, y, 0, b - a, 0.004, 0.004, M.white);
  return m.geometry();
}

/** A dumpster (89, 102): a dark steel bin with a black lid and side pockets. */
function dumpster() {
  const m = new Model();
  m.box(0, 0.65, 0, 1.9, 1.1, 1.15, M.darkMetal);
  m.bar({ x: -0.95, y: 1.22, z: -0.6 }, { x: 0.95, y: 1.22, z: -0.6 }, 0.02, 0.02, M.darkMetal);
  m.box(0, 1.24, 0.06, 1.92, 0.05, 1.28, M.signBlack);
  for (const x of [-0.98, 0.98]) m.box(x, 0.85, 0, 0.06, 0.14, 0.9, M.darkMetal);
  for (const x of [-0.8, 0.8]) for (const z of [-0.45, 0.45]) m.cyl(x, z, 0, 0.1, 0.05, M.signBlack, 8);
  return m.geometry();
}

/** A wooden picnic table with its benches. */
function picnicTable() {
  const m = new Model();
  for (let i = 0; i < 5; i++) m.box(0, 0.76, -0.3 + i * 0.15, 1.85, 0.04, 0.13, M.timber);
  for (const z of [-0.62, 0.62]) for (let i = 0; i < 2; i++) m.box(0, 0.45, z + (i - 0.5) * 0.15, 1.85, 0.04, 0.13, M.timber);
  for (const x of [-0.7, 0.7]) for (const s of [-1, 1]) m.bar({ x, y: 0.74, z: 0 }, { x, y: 0, z: s * 0.75 }, 0.05, 0.09, M.timber);
  for (const x of [-0.7, 0.7]) m.box(x, 0.42, 0, 0.05, 0.05, 1.5, M.timber);
  return m.geometry();
}

function flagpole() {
  const m = new Model();
  m.cyl(0, 0, 0, 10, 0.08, M.white, 10, 0.045);
  m.cyl(0, 0, 10, 10.15, 0.07, M.alu, 10);
  m.box(0, 0.08, 0, 0.6, 0.16, 0.6, M.concrete);
  return m.geometry();
}

// -------------------------------------------------------------------------------------------------- placing

type Kind = 'steel' | 'maroon' | 'pink' | 'wood' | 'plaza' | 'bins' | 'binBlue' | 'binBlack' | 'shelter' | 'racks' | 'marker' | 'directory'
  | 'column' | 'boulder0' | 'boulder1' | 'boulder2' | 'memorial' | 'net' | 'dumpster' | 'picnic' | 'flag';

interface Place { t: Kind; x: number; z: number; yaw?: number; s?: number; face?: 'water' | 'path' | 'along'; name?: string; lines?: string[] }

/**
 * What OpenStreetMap does not map, placed from the photographs. Facing: 'water' turns it to the nearest pond
 * edge, 'path' to the nearest path, 'along' lays it along the nearest path; otherwise `yaw` (radians, 0 = facing +z).
 */
const PLACED: Place[] = [
  // the oak plaza south of New Computer Science (151, 154): bins by its edge; OSM maps its benches
  { t: 'bins', x: -66.5, z: 166, face: 'path' }, { t: 'binBlue', x: -49.5, z: 168, face: 'path' }, { t: 'bins', x: -54.5, z: 178.5, face: 'path' },
  // the column in the path junction west of the plaza, and the wayfinding sign beside it (60, 157, 160, 161)
  { t: 'column', x: -74, z: 182 },
  { t: 'directory', x: -74, z: 179.4, yaw: 2.36, lines: ['NEW COMPUTER SCIENCE', 'ENGINEERING', 'ROTH QUAD', 'ROTH CAFETERIA'] },
  // the steel bench on the asphalt spur at the pond's north-east bank, the memorial boulder in the bed behind it,
  // a blue bin by the path (166-180)
  { t: 'steel', x: -59.6, z: 221, face: 'water' }, { t: 'memorial', x: -55.8, z: 216.8, yaw: -2.2 }, { t: 'binBlue', x: -51.5, z: 216.5 },
  { t: 'steel', x: -99.5, z: 216, face: 'path' },
  // weathered wooden benches on concrete along the east bank, facing the water (193-201), a hydrant-side bin
  { t: 'wood', x: -51.5, z: 246, face: 'water' }, { t: 'wood', x: -50.2, z: 270, face: 'water' }, { t: 'binBlue', x: -47.4, z: 274 },
  // boulders on the west bank (189) and by the paths (8, 164, 222, 226, 290)
  { t: 'boulder1', x: -88.5, z: 238, s: 0.55, yaw: 0.4 }, { t: 'boulder0', x: -85.6, z: 243.5, s: 0.45, yaw: 2.1 },
  { t: 'boulder2', x: -75.5, z: 312, s: 0.42, yaw: 1.2 }, { t: 'boulder0', x: -4.6, z: 273.6, s: 0.36, yaw: 0.9 },
  // the Hendrix marker at the south wing's corner on the drive to the entrance, a maroon bench by the stair door
  // (182-183, 226-228, 236)
  { t: 'marker', x: -6.3, z: 271.6, yaw: 0.6, name: 'HENDRIX' }, { t: 'maroon', x: -17, z: 273.6, yaw: 0 },
  // Gershwin: its marker with a blue bin, two pink benches facing the volleyball lawn (253-256)
  { t: 'marker', x: 35.0, z: 320.5, yaw: -Math.PI / 2, name: 'GERSHWIN' }, { t: 'binBlue', x: 35.2, z: 322.2 },
  { t: 'pink', x: 17.0, z: 301.6, yaw: -Math.PI / 2 }, { t: 'pink', x: 17.0, z: 305.8, yaw: -Math.PI / 2 },
  // bins by the bike shelter (205)
  { t: 'binBlue', x: -55.2, z: 315.6 },
];

/** Builds the models and every placement into one group. */
export function buildFurniture(doc: CampusDoc, surface: Surface, osm: Obj[]) {
  const group = new THREE.Group();
  group.name = 'furniture';
  const mat = detailMaterial();
  const geos: Record<Kind, () => THREE.BufferGeometry> = {
    steel: () => steelBench(M.benchSteel), maroon: () => steelBench(M.maroon), pink: () => steelBench(M.pink),
    wood: woodBench, plaza: plazaBench, bins: binPair, binBlue: () => binOne(M.recycle), binBlack: () => binOne(M.bin),
    shelter: bikeShelter, racks: uRacks, marker: hallMarker, directory: directorySign, column,
    boulder0: () => boulder(0), boulder1: () => boulder(1), boulder2: () => boulder(2), memorial,
    net: () => volleyNet(10), dumpster, picnic: picnicTable, flag: flagpole,
  };

  const paths = doc.lines.filter((l) => l.k === 'foot' || l.k === 'road');
  const water = doc.areas.filter((a) => a.k === 'water');
  const places: Place[] = [];

  // from OpenStreetMap
  for (const o of osm) {
    const tag = (k: string) => (o[k] as string | undefined) ?? '';
    let t: Kind | undefined, face: Place['face'] = 'path';
    switch (o.k) {
      case 'bench':
        if (tag('backrest') === 'no') t = 'plaza';
        else t = /red|maroon/.test(tag('colour')) ? 'maroon' : /pink/.test(tag('colour')) ? 'pink' : 'steel';
        if (nearestOnRings(water.map((a) => a.r), o.x, o.z).d < 18) face = 'water';
        break;
      case 'waste_basket': t = 'bins'; break;
      case 'waste_disposal': t = 'dumpster'; face = 'along'; break;
      case 'bicycle_parking':
        if (tag('bicycle_parking') === 'wall_loops') break;
        t = tag('covered') === 'yes' ? 'shelter' : 'racks'; face = 'along'; break;
      case 'information': if (/board|map/.test(tag('information'))) t = 'directory'; break;
      case 'stone': t = (['boulder0', 'boulder1', 'boulder2'] as const)[Math.floor(hash(o.x, o.z) * 3)]; face = undefined; break;
      case 'picnic_table': t = 'picnic'; face = 'along'; break;
      case 'flagpole': t = 'flag'; face = undefined; break;
    }
    if (!t) continue;
    places.push({ t, x: o.x, z: o.z, face, s: t.startsWith('boulder') ? 0.35 + 0.35 * hash(o.z, o.x) : undefined, yaw: face ? undefined : hash(o.x + 1, o.z) * 6.28 });
  }
  places.push(...PLACED);

  // the plaza's benches: OSM maps five backless ones round the oaks; turn them about the centre, as photographed
  const plazaC = { x: -58, z: 171.5 };
  for (const p of places) {
    if (p.t === 'plaza' && Math.hypot(p.x - plazaC.x, p.z - plazaC.z) < 9) {
      p.face = undefined;
      p.yaw = Math.atan2(p.x - plazaC.x, p.z - plazaC.z) + Math.PI / 2 + (hash(p.x, p.z) - 0.5) * 0.6;
    }
  }

  // a sand volleyball court for each small pitch near Roth (249-252): a net across its middle
  for (const a of volleyCourts(doc)) {
    const r = a.r;
    let best = 0, ax = 1, az = 0;
    for (let i = 0; i < r.length; i += 2) {
      const j = (i + 2) % r.length, dx = r[j] - r[i], dz = r[j + 1] - r[i + 1], l = Math.hypot(dx, dz);
      if (l > best) { best = l; ax = dx / l; az = dz / l; }
    }
    let cx = 0, cz = 0;
    for (let i = 0; i < r.length; i += 2) { cx += r[i]; cz += r[i + 1]; }
    cx /= r.length / 2; cz /= r.length / 2;
    // the net runs across the court: along the short side, i.e. its normal is the long side
    places.push({ t: 'net', x: cx, z: cz, yaw: Math.atan2(ax, az) });
  }

  // turn, place, and instance
  const byKind = new Map<Kind, THREE.Matrix4[]>();
  const tmp = new THREE.Object3D();
  for (const p of places) {
    let yaw = p.yaw ?? 0;
    if (p.face === 'water') {
      const n = nearestOnRings(water.map((a) => a.r), p.x, p.z);
      if (n.d < 40) yaw = Math.atan2(n.x - p.x, n.z - p.z);
    } else if (p.face === 'path' || p.face === 'along') {
      const n = nearestOnRings(paths.map((l) => l.p), p.x, p.z, false);
      if (n.d < 60) yaw = p.face === 'path' ? Math.atan2(n.x - p.x, n.z - p.z) : Math.atan2(-n.dz, n.dx);
    }
    const s = p.s ?? 1;
    // stand on the lowest ground under its footprint, so nothing floats on a slope
    let gy = Infinity;
    for (const [dx, dz] of [[0, 0], [0.8, 0], [-0.8, 0], [0, 0.4], [0, -0.4]]) gy = Math.min(gy, surface.at(p.x + dx * s, p.z + dz * s));
    const sink = p.t.startsWith('boulder') || p.t === 'memorial' ? 0.12 * s : 0;
    tmp.position.set(p.x, gy - sink, p.z);
    tmp.rotation.set(0, yaw, 0);
    tmp.scale.setScalar(s);
    tmp.updateMatrix();
    if (!byKind.has(p.t)) byKind.set(p.t, []);
    byKind.get(p.t)!.push(tmp.matrix.clone());
    if (p.t === 'marker' && p.name) group.add(...markerText(p.name, tmp.matrix));
    if (p.t === 'directory') group.add(directoryText(p.lines ?? [], tmp.matrix));
  }
  for (const [k, ms] of byKind) {
    const mesh = new THREE.InstancedMesh(geos[k](), mat, ms.length);
    ms.forEach((m, i) => mesh.setMatrixAt(i, m));
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.name = `furniture-${k}`;
    group.add(mesh);
  }
  return group;
}

/**
 * Ground pieces that belong with the furniture: the oak plaza's paving (151, 154) and the sand of the volleyball
 * court that OpenStreetMap maps as a pitch (249-252). Called before the ground is built.
 */
export function furnitureAreas(doc: CampusDoc) {
  const out: { k: string; r: number[] }[] = [];
  const r: number[] = [];
  for (let i = 0; i < 40; i++) { const a = (i / 40) * Math.PI * 2; r.push(-58 + Math.cos(a) * 9.5, 171.5 + Math.sin(a) * 9.5); }
  out.push({ k: 'plaza', r });
  for (const a of volleyCourts(doc)) a.k = 'sand';
  return out;
}

/** The small pitch west of Gershwin is a sand volleyball court (249-252). */
function volleyCourts(doc: CampusDoc) {
  return doc.areas.filter((a) => {
    if (a.k !== 'pitch' && a.k !== 'sand') return false;
    let cx = 0, cz = 0;
    for (let i = 0; i < a.r.length; i += 2) { cx += a.r[i]; cz += a.r[i + 1]; }
    cx /= a.r.length / 2; cz /= a.r.length / 2;
    return Math.hypot(cx - 1, cz - 310) < 12;
  });
}

// ---------------------------------------------------------------------------------------------- lettering

function canvasText(draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void, w: number, h: number) {
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  draw(cv.getContext('2d')!, w, h);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function textMaterial(tex: THREE.Texture) {
  const m = new THREE.MeshStandardMaterial({ map: tex, transparent: true, alphaTest: 0.35, roughness: 0.5 });
  patchMaterial(m, {}, 'furniture-text');
  return m;
}

/** The hall's name in white up the marker's black panels, front and back, and "ROTH QUAD" on the aluminium. */
function markerText(name: string, at: THREE.Matrix4) {
  const font = '600 80px "Helvetica Neue", Arial, sans-serif';
  const tex = canvasText((ctx, w, h) => {
    ctx.translate(0, h);
    ctx.rotate(-Math.PI / 2);
    // drawn along the canvas' height, reading bottom to top once the plane stands up
    ctx.font = font; ctx.textBaseline = 'middle'; ctx.fillStyle = '#f2f2f0';
    ctx.letterSpacing = '6px';
    ctx.fillText(name, 260, w * 0.62);
    ctx.font = '500 34px "Helvetica Neue", Arial, sans-serif'; ctx.fillStyle = '#2a2c2e';
    ctx.letterSpacing = '3px';
    ctx.fillText('ROTH QUAD', 108, w * 0.1);
  }, 200, 1024);
  const mat = textMaterial(tex);
  const out: THREE.Mesh[] = [];
  for (const s of [1, -1]) {
    const g = new THREE.PlaneGeometry(0.5, 2.56);
    if (s < 0) g.rotateY(Math.PI);
    g.translate(0.0, 0.33 + 1.28, s * 0.148);
    g.applyMatrix4(at);
    const mesh = new THREE.Mesh(g, mat);
    mesh.receiveShadow = true;
    out.push(mesh);
  }
  return out;
}

/** The destinations on a wayfinding panel: a red arrow disc and a name per line. */
function directoryText(lines: string[], at: THREE.Matrix4) {
  const tex = canvasText((ctx) => {
    ctx.textBaseline = 'middle';
    lines.forEach((l, i) => {
      const y = 90 + i * 110;
      ctx.fillStyle = '#b3162a';
      ctx.beginPath(); ctx.arc(52, y, 20, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#f2f2f0';
      ctx.font = '600 44px "Helvetica Neue", Arial, sans-serif';
      ctx.fillText(l, 90, y);
    });
  }, 720, 1000);
  const g = new THREE.PlaneGeometry(1.06, 1.47);
  g.translate(0.55, 1.3, 0.037);
  g.applyMatrix4(at);
  const mesh = new THREE.Mesh(g, textMaterial(tex));
  mesh.receiveShadow = true;
  return mesh;
}

// ------------------------------------------------------------------------------------------------- helpers

function hash(x: number, z: number) {
  const s = Math.sin(x * 127.1 + z * 311.7) * 43758.5453;
  return s - Math.floor(s);
}

/** Nearest point on any of the given polylines (closed rings if `closed`), with the direction of that segment. */
function nearestOnRings(rings: number[][], x: number, z: number, closed = true) {
  let best = { d: Infinity, x, z, dx: 1, dz: 0 };
  for (const r of rings) {
    const n = r.length / 2;
    for (let i = 0; i < (closed ? n : n - 1); i++) {
      const j = (i + 1) % n;
      const ax = r[2 * i], az = r[2 * i + 1], vx = r[2 * j] - ax, vz = r[2 * j + 1] - az;
      const l2 = vx * vx + vz * vz || 1, t = Math.max(0, Math.min(1, ((x - ax) * vx + (z - az) * vz) / l2));
      const px = ax + vx * t, pz = az + vz * t, d = Math.hypot(x - px, z - pz);
      if (d < best.d) { const l = Math.sqrt(l2); best = { d, x: px, z: pz, dx: vx / l, dz: vz / l }; }
    }
  }
  return best;
}
