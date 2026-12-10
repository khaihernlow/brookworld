import * as THREE from 'three';
import type { Building, CampusDoc } from '../data/campus.ts';
import type { Surface } from './ground.ts';
import { patchMaterial } from './shared.ts';
import { landmarkFor } from './landmarks.ts';
import { faceRuns } from './faces.ts';

/**
 * Buildings: footprints from OpenStreetMap raised to the heights the LiDAR measured, stepped where the roof steps,
 * pitched where it slopes. Facades, windows and who is in at what hour are procedural; the form is measured.
 */

// facade styles
const S_PUNCHED = 0, S_RIBBON = 1, S_CURTAIN = 2, S_HOUSE = 3, S_PLAIN = 4, S_GARAGE = 5, S_ROTH = 6;
// 7: New Computer Science brick; 8: louvred metal (mechanical penthouses). See landmarks.ts.
// uses, for when the lights are on
const U_ACADEMIC = 0, U_DORM = 1, U_HOSPITAL = 2, U_HOUSE = 3, U_OTHER = 4;

const srgb = (hex: string | number) => new THREE.Color(hex as THREE.ColorRepresentation);

/** Buildings we know by name: their look on the real campus. */
const LANDMARKS: [RegExp, { style: number; wall: string; roof?: string; floor?: number }][] = [
  // Roth Quad (photographed 2026-12-10): brutalist dorms of board-formed concrete and dark brown brick
  [/^(Mount|Hendrix|Gershwin|Whitman|Cardozo) College/i, { style: S_ROTH, wall: '#b8ab98', roof: '#58595c', floor: 3.0 }],
  [/^Roth Cafe/i, { style: S_RIBBON, wall: '#b4a894', roof: '#5a5b5e', floor: 3.6 }],
  [/Computer Science/i, { style: S_PUNCHED, wall: '#a4553a', roof: '#6b6c6f', floor: 4.2 }],
  [/Charles B\. Wang Center/i, { style: S_CURTAIN, wall: '#b9b2a6', roof: '#9a3b2b', floor: 4.5 }],
  [/Simons Center|Laufer Center|Medical and Research Translation|Center of Excellence in Wireless|Life Sciences|Bioengineering|Centers for Molecular/i, { style: S_CURTAIN, wall: '#c9cdd0', floor: 4.2 }],
  [/Computer Science|Frey Hall|Engineering|Innovation/i, { style: S_RIBBON, wall: '#b07a5a', floor: 4.0 }],
  [/Melville|Library|Javits|Humanities|Psychology|Harriman|Administration/i, { style: S_PUNCHED, wall: '#7f5540', roof: '#57585b', floor: 4.0 }],
  [/Staller|Union|Earth & Space|Physics|Math Tower|Social and Behavioral|Chemistry|Light Engineering|Heavy Engineering|Computing Center/i, { style: S_RIBBON, wall: '#8c8478', roof: '#5d5e61', floor: 4.0 }],
  [/Health Sciences|Hospital|University Hospital/i, { style: S_RIBBON, wall: '#8f8a82', floor: 4.2 }],
  [/Stadium|Arena|Sports Complex|Fieldhouse|Gymnasium/i, { style: S_PLAIN, wall: '#a49d93', floor: 6 }],
  [/Parking Garage|Garage/i, { style: S_GARAGE, wall: '#a8a49c', floor: 3.2 }],
];

const SIDING = ['#e9e6de', '#d8d2c4', '#c9c2b0', '#b8c2c6', '#ece8dc', '#9fa69a', '#c4b49a', '#e2dccc', '#a9b4bb', '#f0ede6'];
const SHINGLE = ['#3d3b3a', '#4a4440', '#2f3033', '#55504a', '#5b4a3c', '#3b3f46'];
const BRICK = ['#7a4a37', '#85533e', '#6d4333', '#8e5d46', '#734a3a', '#99694f'];
const TAN = ['#a48868', '#b09474', '#9a7f62'];
const ROOF = ['#4f5054', '#5b5c60', '#46474b', '#c4c6c8', '#b9bbbd', '#615f5b'];
const CONCRETE = ['#8f8a82', '#9a948a', '#837e77', '#a39c90'];

function hash(n: number) {
  let x = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b);
  x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35); x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}

function lookOf(b: Building) {
  const look = lookBase(b);
  // the roof as the aerial photo shows it, a little desaturated (the photo carries a summer day's light)
  if (b.rc) look.roof = srgb(b.rc).lerp(srgb(b.rc).clone().setScalar(srgb(b.rc).getHSL({ h: 0, s: 0, l: 0 }).l), 0.25);
  return look;
}

function lookBase(b: Building): { style: number; use: number; wall: THREE.Color; roof: THREE.Color; floor: number } {
  const h = hash(b.id);
  const pick = <T,>(a: T[], s = h) => a[Math.floor(s * a.length) % a.length];
  const tagged = (b.colour ? srgb(b.colour) : null);
  const tallest = Math.max(b.y, ...(b.parts?.map((p) => p.y) ?? [])) - b.g;
  let use = U_OTHER;
  if (['dormitory', 'apartments', 'residential'].includes(b.k) || /College|Hall\b|Apartments|Residence/i.test(b.n ?? '') && !/Lecture|Frey|Harriman|Simons|Hall of/i.test(b.n ?? '')) use = U_DORM;
  if (['university', 'school', 'college', 'public'].includes(b.k)) use = use === U_DORM ? U_DORM : U_ACADEMIC;
  if (b.k === 'hospital' || /Hospital|Health Sciences/i.test(b.n ?? '')) use = U_HOSPITAL;
  if (['house', 'detached', 'semidetached_house', 'bungalow'].includes(b.k)) use = U_HOUSE;
  const lm = landmarkFor(b);
  if (lm) return { style: lm.style, use, wall: srgb(lm.wall), roof: srgb(lm.roof), floor: lm.floor };

  for (const [re, look] of LANDMARKS) {
    if (b.n && re.test(b.n)) {
      return { style: look.style, use, wall: tagged ?? srgb(look.wall).offsetHSL(0, 0, (h - 0.5) * 0.04), roof: srgb(look.roof ?? '#6f6d69'), floor: look.floor ?? 4 };
    }
  }
  const small = tallest < 9 && b.r[0].length < 40;
  if (['house', 'detached', 'semidetached_house', 'bungalow', 'garage', 'shed', 'carport', 'barn'].includes(b.k) || (b.k === 'yes' && small && b.roof)) {
    return { style: ['garage', 'shed', 'carport'].includes(b.k) ? S_PLAIN : S_HOUSE, use: U_HOUSE, wall: tagged ?? srgb(pick(SIDING)), roof: srgb(pick(SHINGLE, hash(b.id + 7))), floor: 2.9 };
  }
  if (b.k === 'parking') return { style: S_GARAGE, use: U_OTHER, wall: srgb('#a8a49c'), roof: srgb('#5d5c5a'), floor: 3.2 };
  if (['service', 'industrial', 'warehouse', 'greenhouse', 'shed', 'garages'].includes(b.k)) {
    return { style: S_PLAIN, use: U_OTHER, wall: tagged ?? srgb(pick(CONCRETE)), roof: srgb('#6a6866'), floor: 4.5 };
  }
  // campus buildings: SBU is brown brick and 1960s-70s concrete, with newer glass
  const h2 = hash(b.id + 13);
  const wall = tagged ?? (b.material === 'concrete' ? srgb(pick(CONCRETE)) : srgb(h < 0.58 ? pick(BRICK, h2) : h < 0.78 ? pick(TAN, h2) : pick(CONCRETE, h2)));
  const style = use === U_DORM ? S_PUNCHED : (h < 0.5 ? S_PUNCHED : S_RIBBON);
  return { style, use, wall, roof: srgb(b.roofColour ?? pick(ROOF, hash(b.id + 29))), floor: use === U_DORM ? 3.0 : 4.0 };
}

interface Acc { pos: number[]; nrm: number[]; wall: number[]; sty: number[]; col: number[]; top: number[]; fx: number[]; idx: number[]; owner: number[] }

function signedArea(r: number[]) {
  let a = 0;
  for (let i = 0; i < r.length; i += 2) {
    const j = (i + 2) % r.length;
    a += r[i] * r[j + 1] - r[j] * r[i + 1];
  }
  return a / 2;
}

function pushTri(acc: Acc, a: number, b: number, c: number, want: THREE.Vector3) {
  const p = acc.pos;
  const ux = p[b * 3] - p[a * 3], uy = p[b * 3 + 1] - p[a * 3 + 1], uz = p[b * 3 + 2] - p[a * 3 + 2];
  const vx = p[c * 3] - p[a * 3], vy = p[c * 3 + 1] - p[a * 3 + 1], vz = p[c * 3 + 2] - p[a * 3 + 2];
  const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
  if (nx * want.x + ny * want.y + nz * want.z >= 0) acc.idx.push(a, b, c); else acc.idx.push(a, c, b);
}

let curTop = 0; // height of the wall being emitted above the building's base
let curFx = 0;  // landmark flags of the wall being emitted (landmarks.ts FX_*)
let edgeFx: Record<number, number> | null = null; // flags by edge of the ring being emitted

function vert(acc: Acc, x: number, y: number, z: number, n: THREE.Vector3, w: number[], s: number[], c: THREE.Color) {
  acc.top.push(curTop);
  acc.fx.push(curFx);
  acc.pos.push(x, y, z);
  acc.nrm.push(n.x, n.y, n.z);
  acc.wall.push(w[0], w[1], w[2], w[3]);
  acc.sty.push(s[0], s[1], s[2], s[3]);
  acc.col.push(c.r, c.g, c.b);
  return acc.pos.length / 3 - 1;
}

const _n = new THREE.Vector3();

function walls(acc: Acc, ring: number[], y0: number, y1: number, g: number, outward: boolean, look: ReturnType<typeof lookOf>, seed: number) {
  const ccw = signedArea(ring) > 0;
  const flip = ccw !== outward;
  curTop = y1 - g;
  const n = ring.length / 2;
  const faces = look.style === S_ROTH ? faceRuns(ring) : null;
  for (let i = 0; i < n; i++) {
    const ax = ring[i * 2], az = ring[i * 2 + 1];
    const bx = ring[((i + 1) % n) * 2], bz = ring[((i + 1) % n) * 2 + 1];
    const L = Math.hypot(bx - ax, bz - az);
    if (L < 0.05) continue;
    const dx = (bx - ax) / L, dz = (bz - az) / L;
    _n.set(dz, 0, -dx);
    if (flip) _n.negate();
    const st = [seed, look.style, look.use, 0];
    curFx = edgeFx?.[i] ?? 0;
    // along its face, if the facade is laid out per face
    const ua = faces ? faces.u0[i] : 0, FL = faces ? faces.fl[i] : L;
    const v0 = vert(acc, ax, y0, az, _n, [ua, y0 - g, FL, look.floor], st, look.wall);
    const v1 = vert(acc, bx, y0, bz, _n, [ua + L, y0 - g, FL, look.floor], st, look.wall);
    const v2 = vert(acc, bx, y1, bz, _n, [ua + L, y1 - g, FL, look.floor], st, look.wall);
    const v3 = vert(acc, ax, y1, az, _n, [ua, y1 - g, FL, look.floor], st, look.wall);
    pushTri(acc, v0, v1, v2, _n);
    pushTri(acc, v0, v2, v3, _n);
  }
  curFx = 0;
}

function flatRoof(acc: Acc, rings: number[][], holesPer: number[][][], y: number, look: ReturnType<typeof lookOf>, seed: number) {
  const toV = (r: number[]) => { const o: THREE.Vector2[] = []; for (let i = 0; i < r.length; i += 2) o.push(new THREE.Vector2(r[i], r[i + 1])); return o; };
  for (let k = 0; k < rings.length; k++) {
    const c = toV(rings[k]);
    const holeV = (holesPer[k] ?? []).map(toV);
    let tris: number[][];
    try { tris = THREE.ShapeUtils.triangulateShape(c, holeV); } catch { continue; }
    const all = [...c, ...holeV.flat()];
    const base = acc.pos.length / 3;
    _n.set(0, 1, 0);
    for (const p of all) vert(acc, p.x, y, p.y, _n, [p.x, p.y, 0, look.floor], [seed, look.style, look.use, 1], look.roof);
    for (const t of tris) pushTri(acc, base + t[0], base + t[1], base + t[2], _n);
  }
}

/** Minimum-area bounding rectangle of a ring (rotating calipers over its hull). */
function obb(ring: number[]) {
  const pts: [number, number][] = [];
  for (let i = 0; i < ring.length; i += 2) pts.push([ring[i], ring[i + 1]]);
  pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: number[], a: number[], b: number[]) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo: [number, number][] = [], up: [number, number][] = [];
  for (const p of pts) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); }
  for (const p of pts.slice().reverse()) { while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop(); up.push(p); }
  const hull = lo.slice(0, -1).concat(up.slice(0, -1));
  let best = { area: Infinity, cx: 0, cz: 0, ux: 1, uz: 0, hl: 0, hw: 0 };
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    let ux = b[0] - a[0], uz = b[1] - a[1];
    const l = Math.hypot(ux, uz);
    if (l < 1e-6) continue;
    ux /= l; uz /= l;
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (const p of hull) {
      const u = p[0] * ux + p[1] * uz, v = -p[0] * uz + p[1] * ux;
      minU = Math.min(minU, u); maxU = Math.max(maxU, u); minV = Math.min(minV, v); maxV = Math.max(maxV, v);
    }
    const area = (maxU - minU) * (maxV - minV);
    if (area < best.area) {
      const cu = (minU + maxU) / 2, cv = (minV + maxV) / 2;
      best = { area, cx: cu * ux - cv * uz, cz: cu * uz + cv * ux, ux, uz, hl: (maxU - minU) / 2, hw: (maxV - minV) / 2 };
    }
  }
  // the long axis along u
  if (best.hw > best.hl) best = { ...best, ux: -best.uz, uz: best.ux, hl: best.hw, hw: best.hl };
  return best;
}

function pitchedRoof(acc: Acc, b: Building, eave: number, look: ReturnType<typeof lookOf>, seed: number) {
  const o = obb(b.r[0]);
  const areaRing = Math.abs(signedArea(b.r[0]));
  const hip = b.roof === 'hipped' || areaRing / o.area < 0.82;
  const ov = 0.35;
  const hl = o.hl + ov, hw = o.hw + ov;
  const ridge = Math.max(b.y, eave + 1);
  const eaveY = eave - ov * ((ridge - eave) / Math.max(o.hw, 0.5));
  const P = (u: number, v: number, y: number): [number, number, number] => [o.cx + o.ux * u - o.uz * v, y, o.cz + o.uz * u + o.ux * v];
  const ri = hip ? Math.min(hl - 0.01, hw) : 0; // ridge inset for a hip
  const c1 = P(-hl, -hw, eaveY), c2 = P(hl, -hw, eaveY), c3 = P(hl, hw, eaveY), c4 = P(-hl, hw, eaveY);
  const r1 = P(-hl + ri, 0, ridge), r2 = P(hl - ri, 0, ridge);
  const quad = (a: number[], bb: number[], c: number[], d: number[]) => {
    const e1 = new THREE.Vector3(bb[0] - a[0], bb[1] - a[1], bb[2] - a[2]), e2 = new THREE.Vector3(d[0] - a[0], d[1] - a[1], d[2] - a[2]);
    const n = e1.clone().cross(e2).normalize();
    if (n.y < 0) n.negate();
    const st = [seed, look.style, look.use, 2];
    const ia = vert(acc, a[0], a[1], a[2], n, [0, 0, 0, 0], st, look.roof), ib = vert(acc, bb[0], bb[1], bb[2], n, [0, 0, 0, 0], st, look.roof);
    const ic = vert(acc, c[0], c[1], c[2], n, [0, 0, 0, 0], st, look.roof), id = vert(acc, d[0], d[1], d[2], n, [0, 0, 0, 0], st, look.roof);
    pushTri(acc, ia, ib, ic, n); pushTri(acc, ia, ic, id, n);
  };
  const tri = (a: number[], bb: number[], c: number[], isWall: boolean) => {
    const e1 = new THREE.Vector3(bb[0] - a[0], bb[1] - a[1], bb[2] - a[2]), e2 = new THREE.Vector3(c[0] - a[0], c[1] - a[1], c[2] - a[2]);
    const n = e1.clone().cross(e2).normalize();
    // point away from the building's centre
    const mx = (a[0] + bb[0] + c[0]) / 3 - o.cx, mz = (a[2] + bb[2] + c[2]) / 3 - o.cz;
    if (n.x * mx + n.z * mz < 0 && !(n.y > 0.2)) n.negate();
    if (!isWall && n.y < 0) n.negate();
    const st = isWall ? [seed, look.style, look.use, 3] : [seed, look.style, look.use, 2];
    const colr = isWall ? look.wall : look.roof;
    const ia = vert(acc, a[0], a[1], a[2], n, [0, a[1] - b.g, 1, look.floor], st, colr);
    const ib = vert(acc, bb[0], bb[1], bb[2], n, [1, bb[1] - b.g, 1, look.floor], st, colr);
    const ic = vert(acc, c[0], c[1], c[2], n, [0.5, c[1] - b.g, 1, look.floor], st, colr);
    pushTri(acc, ia, ib, ic, n);
  };
  // long slopes
  quad(c1, c2, r2, r1);
  quad(c4, c3, r2, r1);
  if (hip) {
    tri(c1, c4, r1, false);
    tri(c2, c3, r2, false);
  } else {
    // gable ends: wall triangles from the eave to the ridge, set back by the overhang
    const g1 = P(-o.hl, -o.hw, eave), g2 = P(-o.hl, o.hw, eave), g3 = P(-o.hl, 0, ridge);
    const g4 = P(o.hl, -o.hw, eave), g5 = P(o.hl, o.hw, eave), g6 = P(o.hl, 0, ridge);
    tri(g1, g2, g3, true);
    tri(g4, g5, g6, true);
    // underside of the overhang is not drawn: the walls below hide it from street level
  }
}

export interface BuildingChunk { mesh: THREE.Mesh; owners: Int32Array }

export function buildBuildings(doc: CampusDoc, surface: Surface) {
  const group = new THREE.Group();
  group.name = 'buildings';
  const CELL = 420;
  const cells = new Map<string, { acc: Acc; ids: number[] }>();
  const [x0, , z0] = doc.extent;
  for (let bi = 0; bi < doc.buildings.length; bi++) {
    const b = doc.buildings[bi];
    const ring0 = b.r[0];
    let cx = 0, cz = 0;
    for (let i = 0; i < ring0.length; i += 2) { cx += ring0[i]; cz += ring0[i + 1]; }
    cx /= ring0.length / 2; cz /= ring0.length / 2;
    const key = `${Math.floor((cx - x0) / CELL)},${Math.floor((cz - z0) / CELL)}`;
    let cell = cells.get(key);
    if (!cell) { cell = { acc: { pos: [], nrm: [], wall: [], sty: [], col: [], top: [], fx: [], idx: [], owner: [] }, ids: [] }; cells.set(key, cell); }
    const acc = cell.acc;
    const startIdx = acc.idx.length;
    const look = lookOf(b);
    const seed = hash(b.id * 31 + 7);
    // sit on the rendered ground: the base goes a little below the lowest point of the surface along the walls
    let g = b.g;
    for (const r of b.r) for (let i = 0; i < r.length; i += 2) g = Math.min(g, surface.at(r[i], r[i + 1]) - 0.3);
    const bb: Building = { ...b, g };
    const pitched = !!b.roof && b.roof !== 'flat' && b.eave !== undefined && !b.parts && b.r.length === 1;
    const top = pitched ? b.eave! : b.y;
    if (b.k === 'roof' || b.k === 'carport') {
      // a canopy: a slab on posts, drawn as a thin box at the measured height
      for (const r of b.r) walls(acc, r, top - 0.5, top, g, true, look, seed);
      flatRoof(acc, b.r, b.h ?? [], top, look, seed);
    } else {
      for (let k = 0; k < b.r.length; k++) {
        edgeFx = k === 0 ? landmarkFor(b)?.edges ?? null : null;
        walls(acc, b.r[k], g, top, g, true, look, seed);
        edgeFx = null;
        for (const h of b.h?.[k] ?? []) walls(acc, h, g, top, g, false, look, seed);
      }
      if (pitched) pitchedRoof(acc, bb, top, look, seed);
      else flatRoof(acc, b.r, b.h ?? [], top, look, seed);
      // stepped parts rise from the main roof, so their walls never share a plane with the walls below
      for (const p of b.parts ?? []) {
        if (p.y <= top + 0.5) continue;
        const ps = landmarkFor(b)?.partStyle;
        walls(acc, p.r, top - 0.05, p.y, g, true, ps !== undefined ? { ...look, style: ps, wall: srgb('#6e7072') } : look, seed);
        flatRoof(acc, [p.r], [], p.y, look, seed);
      }
    }
    const nTri = (acc.idx.length - startIdx) / 3;
    for (let t = 0; t < nTri; t++) acc.owner.push(bi);
  }

  const mat = buildingMaterial();
  const chunks: BuildingChunk[] = [];
  for (const { acc } of cells.values()) {
    if (!acc.idx.length) continue;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(acc.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(acc.nrm, 3));
    g.setAttribute('aWall', new THREE.Float32BufferAttribute(acc.wall, 4));
    g.setAttribute('aStyle', new THREE.Float32BufferAttribute(acc.sty, 4));
    g.setAttribute('aCol', new THREE.Float32BufferAttribute(acc.col, 3));
    g.setAttribute('aTop', new THREE.Float32BufferAttribute(acc.top, 1));
    g.setAttribute('aFx', new THREE.Float32BufferAttribute(acc.fx, 1));
    g.setIndex(acc.pos.length / 3 > 65535 ? new THREE.Uint32BufferAttribute(acc.idx, 1) : new THREE.Uint16BufferAttribute(acc.idx, 1));
    g.computeBoundingBox();
    g.computeBoundingSphere();
    const mesh = new THREE.Mesh(g, mat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    group.add(mesh);
    chunks.push({ mesh, owners: Int32Array.from(acc.owner) });
  }
  return { group, chunks, material: mat };
}

function buildingMaterial() {
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.85, metalness: 0 });
  patchMaterial(mat, {
    vertexHeader: 'attribute vec4 aWall; attribute vec4 aStyle; attribute vec3 aCol; attribute float aTop; attribute float aFx; varying vec4 vWall; varying vec4 vStyle; varying vec3 vCol; varying vec3 vBwN; varying float vTop; varying float vFx;',
    vertexBegin: 'vWall = aWall; vStyle = aStyle; vCol = aCol; vTop = aTop; vFx = aFx;',
    vertexWorld: 'vBwN = normalize(mat3(modelMatrix) * objectNormal);',
    fragmentHeader: /* glsl */ `
      varying vec4 vWall; varying vec4 vStyle; varying vec3 vCol; varying vec3 vBwN; varying float vTop; varying float vFx;
      uniform float uHour;
      float bwRough = 0.85, bwMetal = 0.0;
      vec3 bwEmit = vec3(0.0);
      // share of rooms lit, by use and hour (0 academic, 1 dorm, 2 hospital, 3 house, 4 other)
      float occupancy(float use, float h) {
        float eve = smoothstep(16.5, 18.5, h) * (1.0 - smoothstep(22.0, 24.0, h));
        float late = 1.0 - smoothstep(0.5, 3.0, h) * (1.0 - smoothstep(5.5, 7.5, h));
        float day = smoothstep(7.0, 8.5, h) * (1.0 - smoothstep(17.0, 19.0, h));
        if (use < 0.5) return 0.08 + 0.55 * day + 0.32 * eve;
        if (use < 1.5) return 0.18 + 0.5 * eve + 0.3 * smoothstep(21.0, 23.0, h) + 0.25 * (h < 3.0 ? 1.0 - h / 3.0 : 0.0) + 0.2 * smoothstep(6.0, 8.0, h) * (1.0 - smoothstep(9.0, 10.0, h));
        if (use < 2.5) return 0.62;
        if (use < 3.5) return 0.04 + 0.42 * eve + 0.25 * smoothstep(5.5, 6.5, h) * (1.0 - smoothstep(8.0, 9.0, h)) + 0.15 * smoothstep(22.0, 23.0, h) * (1.0 - late * 0.0);
        return 0.06 + 0.4 * day + 0.15 * eve;
      }
    `,
    fragmentColor: /* glsl */ `
      {
        vec3 base = vCol;
        float seed = vStyle.x, style = vStyle.y, use = vStyle.z, part = vStyle.w;
        float dist = length(vBwWorld - cameraPosition);
        float n1 = bwNoise(vBwWorld.xz * 0.7 + vBwWorld.y * 0.9);
        if (part < 0.5 || part > 2.5) {
          // walls: floors and windows laid out on each wall, centred, with solid margins at the corners
          float u = vWall.x, v = vWall.y, L = vWall.z, fh = vWall.w;
          float colW = style < 0.5 ? (use > 0.5 && use < 1.5 ? 2.2 : 3.0) : style < 1.5 ? 3.2 : style < 2.5 ? 1.6 : style < 3.5 ? 3.4 : 6.0;
          float nCol = max(floor((L - 1.2) / colW), 0.0);
          float u0 = (L - nCol * colW) * 0.5;
          float cu = (u - u0) / colW;
          float colI = floor(cu);
          float fx = fract(cu);
          float floorI = floor(v / fh);
          float fy = fract(v / fh);
          float inCols = step(0.0, cu) * step(cu, nCol) * step(1.0, nCol);
          float ww = style < 0.5 ? 0.42 : style < 1.5 ? 0.86 : style < 2.5 ? 0.9 : style < 3.5 ? 0.32 : 0.2;
          float wy0 = style < 0.5 ? 0.3 : style < 1.5 ? 0.32 : style < 2.5 ? 0.06 : style < 3.5 ? 0.3 : 0.4;
          float wy1 = style < 0.5 ? 0.78 : style < 1.5 ? 0.8 : style < 2.5 ? 0.97 : style < 3.5 ? 0.78 : 0.7;
          float aa = clamp(fwidth(cu) * 1.5, 0.0, 0.5), ay = clamp(fwidth(v / fh) * 1.5, 0.0, 0.5);
          float wx = smoothstep(0.5 - ww * 0.5 - aa, 0.5 - ww * 0.5 + aa, fx) * smoothstep(0.5 + ww * 0.5 + aa, 0.5 + ww * 0.5 - aa, fx);
          float wyy = smoothstep(wy0 - ay, wy0 + ay, fy) * smoothstep(wy1 + ay, wy1 - ay, fy);
          // whole floors only: none in the parapet band under the roof, none on walls too short for a storey
          float floorsFit = floor((vTop - 0.4) / fh);
          float win = wx * wyy * inCols * step(floorI + 0.5, floorsFit) * step(0.0, v);
          if (style > 4.5) win = 0.0;
          if (part > 2.5) win = 0.0; // gable ends
          // facade texture
          float brick = 0.0;
          if (style < 0.5 || style > 2.5 && style < 3.5) {
            vec2 bc = vec2(u / 0.23, v / 0.075);
            bc.x += step(1.0, mod(floor(bc.y), 2.0)) * 0.5;
            vec2 bf = abs(fract(bc) - 0.5);
            brick = smoothstep(0.42, 0.48, max(bf.x * 1.0, bf.y)) * smoothstep(60.0, 10.0, dist);
          }
          if (style > 2.5 && style < 3.5) {
            // siding: horizontal lap boards
            brick = smoothstep(0.85, 0.95, fract(v / 0.2)) * smoothstep(50.0, 8.0, dist) * 0.6;
          }
          vec3 wallC = base * (0.88 + 0.18 * n1) * (1.0 - brick * 0.18);
          // a band of darker concrete at each floor line on ribbon and curtain facades
          if (style > 0.5 && style < 2.5) wallC *= 1.0 - 0.12 * smoothstep(0.02, 0.0, abs(fy - 0.02)) ;
          if (style > 4.5) {
            // parking deck: open slots between the floor slabs
            float slot = smoothstep(0.32, 0.36, fy) * smoothstep(0.88, 0.84, fy) * step(0.6, v);
            wallC = mix(wallC, vec3(0.012), slot);
          }
          // dirt and grime gather at the foot of walls
          wallC *= 0.78 + 0.22 * smoothstep(0.0, 1.4, v);
          // glass: dark, glossy, catching the sky; a few blinds drawn
          float hsh = bwHash(vec2(colI + seed * 97.0, floorI + seed * 31.0));
          vec3 glass = mix(vec3(0.018, 0.022, 0.026), vec3(0.05, 0.055, 0.06), hsh);
          float blinds = step(0.78, bwHash(vec2(colI * 1.7 + seed, floorI * 2.3)));
          glass = mix(glass, vec3(0.2, 0.19, 0.17), blinds * 0.6 * step(fy, mix(wy0, wy1, 0.6)) * step(wy0, fy));
          vec3 col = mix(wallC, glass, win);
          bwRough = mix(0.86, 0.06, win);
          bwMetal = mix(0.0, 0.0, win);
          // lights in the windows: rooms on or off by occupancy at this hour
          float occ = occupancy(use, uHour);
          float on = step(hsh, occ) * win;
          vec3 warm = mix(vec3(1.0, 0.72, 0.42), vec3(1.0, 0.86, 0.66), bwHash(vec2(floorI, colI + 3.0)));
          vec3 cool = mix(vec3(0.92, 0.94, 0.95), vec3(1.0, 0.88, 0.72), bwHash(vec2(colI, floorI + 5.0)));
          vec3 lc = (use > 0.5 && use < 1.5) || (use > 2.5 && use < 3.5) ? warm : cool;
          float flick = 0.75 + 0.25 * bwHash(vec2(colI + 11.0, floorI * 3.0 + seed));
          bwEmit = lc * on * flick * (1.0 - blinds * 0.5) * uLamps;
          if (style > 5.5 && style < 6.5) {
            // Roth Quad dorms, as photographed: a recessed board-formed concrete plinth and a thick slab band at the
            // ground; then per floor a continuous ribbon of dark bronze-framed windows (curtains, window air
            // conditioners) over a concrete spandrel band; full-height concrete piers at the ends of long walls;
            // short walls are concrete with a brown brick panel and a tall narrow window; a deep concrete fascia and a
            // thin dark coping on top.
            float aaU = fwidth(u) * 1.2 + 0.01, aaV = fwidth(v) * 1.2 + 0.01;
            float plinth = 1.75, slab = 0.55, fasc = 1.05;
            float nF = max(2.0, floor((vTop - plinth - slab - fasc) / 2.9 + 0.4));
            float fh2 = (vTop - plinth - slab - fasc) / nF;
            float vf = v - plinth - slab;
            float fi = floor(vf / fh2), fv = vf - fi * fh2;
            // OpenStreetMap draws each face as a chain of short edges between small jogs: any edge of 3.5 m or more
            // carries the ribbon of windows; only long ones end in full-height piers
            bool longWall = L > 6.0;
            float pierW = L > 12.0 ? min(2.3, L * 0.12) : 0.3;
            float pier = longWall ? max(1.0 - smoothstep(pierW - aaU, pierW + aaU, u), smoothstep(L - pierW - aaU, L - pierW + aaU, u)) : 0.0;
            // board-formed concrete: vertical boards, streaks of weathering
            float board = smoothstep(0.43, 0.5, abs(fract(u / 0.3) - 0.5)) * smoothstep(40.0, 6.0, dist);
            float streak = bwNoise(vec2(u * 1.1, v * 0.07 + seed * 9.0));
            vec3 conc = vec3(0.36, 0.33, 0.28) * (0.84 + 0.24 * streak) * (1.0 - board * 0.1);
            conc *= 1.0 - 0.1 * smoothstep(0.6, 0.85, bwNoise(vec2(u * 0.5 + seed, v * 1.3)));
            // the band layout
            float inPlinth = 1.0 - smoothstep(plinth - aaV, plinth + aaV, v);
            float inSlab = smoothstep(plinth - aaV, plinth + aaV, v) * (1.0 - smoothstep(plinth + slab - aaV, plinth + slab + aaV, v));
            float inFasc = smoothstep(vTop - fasc - aaV, vTop - fasc + aaV, v);
            float coping = smoothstep(vTop - 0.16 - aaV, vTop - 0.16 + aaV, v);
            float winH = fh2 * 0.6;
            float inWin = step(0.0, vf) * smoothstep(0.08 - aaV, 0.08 + aaV, fv) * (1.0 - smoothstep(0.08 + winH - aaV, 0.08 + winH + aaV, fv)) * step(fi + 0.5, nF);
            vec3 col2 = conc;
            float wr = 0.0;
            if (longWall) {
              // a ribbon of windows between the piers
              float ribbon = inWin * (1.0 - pier) * (1.0 - inFasc);
              float mu = (u - pierW) / 1.12;
              float mull = smoothstep(0.02, 0.0, abs(abs(fract(mu) - 0.5) * 1.12 - 0.56));
              float mul2 = smoothstep(0.03, 0.0, abs(abs(fract(mu * 0.5) - 0.5) * 2.24 - 1.12));
              float wv2 = (fv - 0.08) / winH;
              float sash = smoothstep(0.02, 0.0, abs(wv2 - 0.62) * winH - 0.015);
              float cell = floor(mu);
              float hh = bwHash(vec2(cell + seed * 41.0, fi + seed * 13.0));
              // about half the rooms show a curtain, drawn part way across
              float curtain = step(0.52, hh) * step(0.05, fract(mu)) * step(fract(mu), mix(0.35, 0.8, fract(hh * 5.3)));
              vec3 g2 = mix(vec3(0.015, 0.02, 0.025), vec3(0.4, 0.39, 0.36) * (0.85 + 0.15 * sin(fract(mu) * 60.0)), curtain * 0.8);
              // a window air conditioner in the bottom of some panes
              float ac = step(0.55, bwHash(vec2(cell * 2.7 + seed, fi * 1.9))) * step(0.2, fract(mu)) * step(fract(mu), 0.78) * step(wv2, 0.32);
              float grille = 0.85 + 0.15 * step(0.5, fract(wv2 * 40.0));
              g2 = mix(g2, vec3(0.62, 0.63, 0.61) * grille, ac);
              vec3 bronze = vec3(0.07, 0.05, 0.04);
              g2 = mix(g2, bronze, max(max(mull, mul2), sash) * (1.0 - ac));
              col2 = mix(conc, g2, ribbon);
              wr = ribbon * (1.0 - max(mull, mul2)) * (1.0 - ac);
              bwEmit = mix(vec3(1.0, 0.78, 0.5), vec3(1.0, 0.9, 0.75), hh) * step(hh, occupancy(use, uHour)) * wr * (0.5 + 0.5 * curtain) * uLamps;
              bwRough = mix(0.9, mix(0.06, 0.65, max(curtain, ac)), ribbon);
            } else {
              // short walls: a brown brick panel with a tall narrow window, in a concrete surround
              vec2 bc = vec2(u / 0.205, v / 0.068);
              bc.x += step(1.0, mod(floor(bc.y), 2.0)) * 0.5;
              vec2 bf = abs(fract(bc) - 0.5);
              float mortar = smoothstep(0.42, 0.48, max(bf.x, bf.y)) * smoothstep(30.0, 5.0, dist);
              vec3 brk = vec3(0.13, 0.112, 0.104) * (0.86 + 0.28 * bwHash(floor(bc) + seed)) * (1.0 + mortar * 0.45);
              // the tiny jogs (pier returns) are plain concrete; stair faces get the brick panel and the narrow window
              float panel = step(1.5, L) * smoothstep(0.35 - aaU, 0.35 + aaU, u) * (1.0 - smoothstep(L - 0.35 - aaU, L - 0.35 + aaU, u));
              float narrow = smoothstep(L * 0.5 - 0.5 - aaU, L * 0.5 - 0.5 + aaU, u) * (1.0 - smoothstep(L * 0.5 + 0.5 - aaU, L * 0.5 + 0.5 + aaU, u)) * inWin * step(2.5, L);
              col2 = mix(conc, brk, panel * step(plinth + slab, v) * (1.0 - inFasc));
              col2 = mix(col2, vec3(0.03, 0.035, 0.04), narrow);
              wr = narrow;
              bwRough = mix(0.9, 0.08, narrow);
              bwEmit = vec3(1.0, 0.85, 0.6) * narrow * step(0.5, bwHash(vec2(fi, seed))) * uLamps;
            }
            // the plinth is a shade darker and dirtier; the slab band lighter; the coping dark brown
            col2 = mix(col2, conc * 0.86 * (0.85 + 0.15 * smoothstep(0.0, 1.0, v)), inPlinth);
            col2 = mix(col2, conc * 1.08, inSlab);
            col2 = mix(col2, conc * 1.04, inFasc * (1.0 - coping));
            col2 = mix(col2, vec3(0.09, 0.065, 0.05), coping);
            col = col2;
            win = wr;
          }
          if (style > 6.5 && style < 7.5) {
            // New Computer Science: orange-red brick with a soldier course at each floor; white-framed windows with
            // a cross mullion and a white sill; per-wall: white fins between bays, a ribbon of wide windows below
            float fxf = vFx;
            bool fins = mod(fxf, 2.0) > 0.5, ribbon = mod(floor(fxf / 2.0), 2.0) > 0.5, blank = mod(floor(fxf / 4.0), 2.0) > 0.5;
            float aaU = fwidth(u) * 1.2 + 0.01, aaV = fwidth(v) * 1.2 + 0.01;
            vec2 bc = vec2(u / 0.205, v / 0.068);
            bc.x += step(1.0, mod(floor(bc.y), 2.0)) * 0.5;
            vec2 bf = abs(fract(bc) - 0.5);
            float mortar = smoothstep(0.42, 0.48, max(bf.x, bf.y)) * smoothstep(30.0, 5.0, dist);
            vec3 brk = vec3(0.34, 0.115, 0.065) * (0.85 + 0.3 * bwHash(floor(bc) + seed)) * (1.0 + mortar * 0.7);
            float fv = mod(v, fh), fi = floor(v / fh);
            float soldier = smoothstep(fh - 0.3 - aaV, fh - 0.3 + aaV, fv) * (1.0 - smoothstep(fh - 0.08 - aaV, fh - 0.08 + aaV, fv));
            brk *= 1.0 - soldier * 0.14;
            float coping = smoothstep(vTop - 0.35 - aaV, vTop - 0.35 + aaV, v);
            float cW = 3.4, nC = max(floor((L - 1.6) / cW), 0.0), uS = (L - nC * cW) * 0.5;
            float cu2 = (u - uS) / cW, ci = floor(cu2), cf = fract(cu2);
            float inC = step(0.0, cu2) * step(cu2, nC) * step(1.0, nC);
            bool rib = ribbon && fi < 0.5;
            float ww2 = rib ? 0.86 : 0.48, y0 = rib ? 0.1 : 0.3, y1 = rib ? 0.74 : 0.7;
            float aaC = clamp(fwidth(cu2) * 1.5, 0.0, 0.5), aaF = clamp(fwidth(fv / fh) * 1.5, 0.0, 0.5);
            float wx2 = smoothstep(0.5 - ww2 * 0.5 - aaC, 0.5 - ww2 * 0.5 + aaC, cf) * smoothstep(0.5 + ww2 * 0.5 + aaC, 0.5 + ww2 * 0.5 - aaC, cf);
            float wf = fv / fh;
            float wy2 = smoothstep(y0 - aaF, y0 + aaF, wf) * smoothstep(y1 + aaF, y1 - aaF, wf);
            float okF = step(fi + 0.5, floor((vTop - 0.6) / fh)) * (blank ? 0.0 : 1.0);
            float wn = wx2 * wy2 * inC * okF;
            float lw = ww2 * cW, lu = (cf - (0.5 - ww2 * 0.5)) * cW;
            float lh = (y1 - y0) * fh, lv = (wf - y0) * fh;
            float frame = max(max(1.0 - step(0.07, lu), step(lw - 0.07, lu)), max(1.0 - step(0.07, lv), step(lh - 0.07, lv)));
            frame = max(frame, max(smoothstep(0.035, 0.0, abs(lu - lw * 0.5)), smoothstep(0.035, 0.0, abs(lv - lh * 0.55))));
            if (rib) frame = max(frame, smoothstep(0.035, 0.0, abs(fract(lu / 1.45) - 0.5) * 1.45 - 0.69));
            float sill = wx2 * inC * okF * step(y0 * fh - 0.1, fv) * step(fv, y0 * fh);
            float hs = bwHash(vec2(ci + seed * 97.0, fi + seed * 31.0));
            vec3 gl = mix(vec3(0.05, 0.065, 0.075), vec3(0.09, 0.1, 0.11), hs);
            gl = mix(gl, vec3(0.5, 0.5, 0.48), step(0.6, hs) * step(lh * (0.35 + 0.5 * fract(hs * 7.0)), lv)); // blinds down from the head
            vec3 whiteC = vec3(0.78, 0.78, 0.76);
            float finM = 0.0;
            if (fins) finM = (1.0 - smoothstep(0.11 - aaU, 0.11 + aaU, min(cf, 1.0 - cf) * cW)) * inC * step(0.4, v) * (1.0 - coping);
            vec3 cc = mix(brk, whiteC, max(finM, sill));
            cc = mix(cc, mix(gl, whiteC, frame), wn);
            cc = mix(cc, vec3(0.62, 0.63, 0.64), coping);
            cc *= 0.82 + 0.18 * smoothstep(0.0, 1.2, v);
            col = cc;
            win = wn * (1.0 - frame);
            bwRough = mix(mix(0.88, 0.4, max(finM, coping)), mix(0.05, 0.4, frame), wn);
            bwEmit = vec3(0.92, 0.94, 0.95) * step(hs, occupancy(use, uHour)) * win * uLamps;
          } else if (style > 7.5) {
            // louvred metal: grey ribs, no windows
            float fr = abs(fract(v / 0.15) - 0.5);
            col = vec3(0.42, 0.43, 0.44) * (0.72 + 0.28 * smoothstep(0.05, 0.25, fr)) * (0.95 + 0.08 * n1);
            win = 0.0; bwRough = 0.5; bwEmit = vec3(0.0);
          }
          // wet walls darken a little
          col *= mix(1.0, 0.85, uWet * (1.0 - win));
          diffuseColor.rgb = col;
        } else {
          // roofs: membrane or gravel on flat roofs, shingles on pitched ones
          vec3 rc = base * (0.85 + 0.25 * bwNoise(vBwWorld.xz * 0.5)) * (0.9 + 0.1 * bwNoise(vBwWorld.xz * 3.0));
          if (part > 1.5) {
            float rows = smoothstep(0.8, 0.95, fract(vBwWorld.y / 0.18)) * smoothstep(40.0, 8.0, dist);
            rc *= 1.0 - rows * 0.25;
          }
          // snow lies on roofs first and longest
          float sn = clamp(uSnow * 1.3, 0.0, 1.0) * smoothstep(0.5, 0.8, vBwN.y);
          rc = mix(rc, vec3(0.88, 0.9, 0.94), sn);
          bwRough = mix(mix(0.8, 0.3, uWet), 0.7, sn);
          rc *= mix(1.0, 0.7, uWet * (1.0 - sn));
          diffuseColor.rgb = rc;
        }
      }
    `,
    afterRoughness: 'roughnessFactor = bwRough;',
    emissive: 'totalEmissiveRadiance += bwEmit * 0.75;',
  }, 'building');
  return mat;
}
