import * as THREE from 'three';
import { NOISE_GLSL, U, patchMaterial } from './shared.ts';

/**
 * Trees near the camera, with real structure: a trunk that divides into limbs, branches and twigs. In winter the
 * oaks and maples are bare, so you see through them to the buildings, as on campus in December; leaves come out in
 * May and turn in October. Pines (pitch and white, as around Roth Pond) are a tall bare trunk with a crown of needle
 * clusters near the top.
 *
 * A few tree forms are grown once (seeded, so they are the same every visit) and drawn instanced. Which trees are
 * near is re-chosen as the camera moves; every other tree stays in the light far mesh (trees.ts), which hides the
 * trees this module draws.
 */

type V = THREE.Vector3;

/** A deterministic random source, so every visit grows the same trees. */
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return (s >>> 0) / 4294967296; };
}

interface Builder { pos: number[]; nrm: number[]; kind: number[]; lvl: number[] }

/** A tapered tube from a to b. */
function tube(B: Builder, a: V, b: V, ra: number, rb: number, sides: number, level: number) {
  const axis = new THREE.Vector3().subVectors(b, a);
  const len = axis.length();
  if (len < 1e-5) return;
  axis.divideScalar(len);
  const helper = Math.abs(axis.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
  const u = new THREE.Vector3().crossVectors(axis, helper).normalize();
  const w = new THREE.Vector3().crossVectors(axis, u);
  const ring = (c: V, r: number) => {
    const pts: [V, V][] = [];
    for (let i = 0; i < sides; i++) {
      const t = (i / sides) * Math.PI * 2;
      const n = u.clone().multiplyScalar(Math.cos(t)).addScaledVector(w, Math.sin(t));
      pts.push([c.clone().addScaledVector(n, r), n]);
    }
    return pts;
  };
  const A = ring(a, ra), Bq = ring(b, rb);
  for (let i = 0; i < sides; i++) {
    const j = (i + 1) % sides;
    for (const [p, n] of [A[i], Bq[i], A[j], A[j], Bq[i], Bq[j]]) {
      B.pos.push(p.x, p.y, p.z); B.nrm.push(n.x, n.y, n.z); B.kind.push(0); B.lvl.push(level);
    }
  }
}

/** A clump of foliage (or needles): a lumpy, flattened ball. */
function clump(B: Builder, c: V, r: number, flat: number, rand: () => number, kind: number) {
  const g = new THREE.IcosahedronGeometry(1, 1).toNonIndexed();
  const p = g.attributes.position as THREE.BufferAttribute;
  const v = new THREE.Vector3();
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i);
    const k = 0.75 + 0.5 * rand();
    p.setXYZ(i, c.x + v.x * r * k, c.y + v.y * r * flat * k, c.z + v.z * r * k);
  }
  g.computeVertexNormals();
  const n = g.attributes.normal as THREE.BufferAttribute;
  for (let i = 0; i < p.count; i++) {
    B.pos.push(p.getX(i), p.getY(i), p.getZ(i));
    // normals point out from the clump's centre, so it shades like a soft mass, not facets
    v.set(p.getX(i) - c.x, (p.getY(i) - c.y) / flat, p.getZ(i) - c.z).normalize().lerp(new THREE.Vector3(n.getX(i), n.getY(i), n.getZ(i)), 0.3).normalize();
    B.nrm.push(v.x, v.y, v.z); B.kind.push(kind); B.lvl.push(4);
  }
}

/** A broadleaf (oak, maple): a trunk to about 40% of its height, then limbs that divide down to twigs. */
function growBroadleaf(seed: number, detail: number) {
  const rand = rng(seed * 7919 + 13);
  const B: Builder = { pos: [], nrm: [], kind: [], lvl: [] };
  const maxDepth = detail;
  const grow = (start: V, dir: V, len: number, r: number, depth: number) => {
    // each limb bends a little as it grows, and reaches up and outward
    const segs = depth === 0 ? 3 : depth < 2 ? 3 : 2;
    let p = start.clone();
    const d = dir.clone();
    const sides = depth === 0 ? 7 : depth === 1 ? 6 : depth === 2 ? 4 : 3;
    const pts: V[] = [p.clone()];
    for (let s = 0; s < segs; s++) {
      d.x += (rand() - 0.5) * 0.35; d.z += (rand() - 0.5) * 0.35; d.y += (rand() - 0.35) * 0.25;
      d.normalize();
      const q = p.clone().addScaledVector(d, len / segs);
      const r0 = r * (1 - (0.45 * s) / segs), r1 = r * (1 - (0.45 * (s + 1)) / segs);
      tube(B, p, q, r0, r1, sides, depth);
      p = q;
      pts.push(p.clone());
    }
    if (depth >= maxDepth) {
      // leaves at the twig ends (shown only in season)
      clump(B, p, len * 0.55 + 0.02, 0.7, rand, 1);
      return;
    }
    const n = depth === 0 ? 4 + Math.floor(rand() * 2) : depth === 1 ? 3 : 2 + (rand() < 0.4 ? 1 : 0);
    for (let i = 0; i < n; i++) {
      // children leave along the upper part of the parent, turned out around it
      const t = depth === 0 ? 0.97 : 0.45 + 0.55 * ((i + 1) / n);
      const at = pts[Math.min(pts.length - 1, Math.round(t * (pts.length - 1)))];
      const yaw = (i / n) * Math.PI * 2 + rand() * 1.2;
      const out = new THREE.Vector3(Math.cos(yaw), 0, Math.sin(yaw));
      const spread = depth === 0 ? 0.62 + rand() * 0.25 : 0.45 + rand() * 0.35;
      const cd = d.clone().multiplyScalar(1 - spread).addScaledVector(out, spread);
      cd.y = Math.max(cd.y, depth === 0 ? 0.35 : 0.05) + 0.1;
      cd.normalize();
      grow(at, cd, len * (depth === 0 ? 0.62 + rand() * 0.15 : 0.6 + rand() * 0.15), r * (depth === 0 ? 0.42 : 0.5), depth + 1);
    }
  };
  const trunkH = 0.36 + rand() * 0.12;
  grow(new THREE.Vector3(0, -0.02, 0), new THREE.Vector3((rand() - 0.5) * 0.1, 1, (rand() - 0.5) * 0.1).normalize(), trunkH, 0.0155, 0);
  return finish(B);
}

/** A pine: a tall, nearly bare trunk; short branches in the upper part with clumps of needles. */
function growPine(seed: number) {
  const rand = rng(seed * 104729 + 7);
  const B: Builder = { pos: [], nrm: [], kind: [], lvl: [] };
  const lean = new THREE.Vector3((rand() - 0.5) * 0.12, 1, (rand() - 0.5) * 0.12).normalize();
  // trunk with a slight kink or two
  let p = new THREE.Vector3(0, -0.02, 0);
  const d = lean.clone();
  const trunk: V[] = [p.clone()];
  for (let s = 0; s < 5; s++) {
    d.x += (rand() - 0.5) * 0.12; d.z += (rand() - 0.5) * 0.12; d.normalize();
    const q = p.clone().addScaledVector(d, 0.2);
    tube(B, p, q, 0.011 * (1 - s * 0.16), 0.011 * (1 - (s + 1) * 0.16), 6, 0);
    p = q; trunk.push(p.clone());
  }
  // branches from about 55% of the height upward, near level, with needle clumps along and at the end
  const nb = 9 + Math.floor(rand() * 6);
  for (let i = 0; i < nb; i++) {
    const h = 0.55 + (i / nb) * 0.42 + rand() * 0.03;
    const at = new THREE.Vector3().lerpVectors(trunk[Math.floor(h * 5)], trunk[Math.min(5, Math.floor(h * 5) + 1)], (h * 5) % 1);
    const yaw = rand() * Math.PI * 2;
    const len = (0.12 + rand() * 0.16) * (1.15 - h * 0.5);
    const bd = new THREE.Vector3(Math.cos(yaw), 0.15 + rand() * 0.35, Math.sin(yaw)).normalize();
    const end = at.clone().addScaledVector(bd, len);
    tube(B, at, end, 0.0028, 0.0012, 4, 1);
    clump(B, end, 0.06 + rand() * 0.05, 0.55, rand, 2);
    if (rand() < 0.7) clump(B, at.clone().lerp(end, 0.55), 0.045 + rand() * 0.03, 0.55, rand, 2);
  }
  clump(B, p.clone().add(new THREE.Vector3(0, 0.02, 0)), 0.08, 0.7, rand, 2);
  return finish(B);
}

function finish(B: Builder) {
  // wood first, foliage after, so out of season the leaves are simply not drawn (drawRange stops at the wood)
  const tris = B.kind.length / 3, order: number[] = [];
  for (let t = 0; t < tris; t++) if (B.kind[t * 3] === 0) order.push(t);
  const wood = order.length * 3;
  for (let t = 0; t < tris; t++) if (B.kind[t * 3] !== 0) order.push(t);
  const re = (a: number[], n: number) => { const o: number[] = []; for (const t of order) for (let k = 0; k < 3 * n; k++) o.push(a[t * 3 * n + k]); return o; };
  B = { pos: re(B.pos, 3), nrm: re(B.nrm, 3), kind: re(B.kind, 1), lvl: re(B.lvl, 1) };
  const g = new THREE.BufferGeometry();
  // normalise: height 1; measure the crown's radius
  let maxY = 0, maxR = 0;
  for (let i = 0; i < B.pos.length; i += 3) { maxY = Math.max(maxY, B.pos[i + 1]); maxR = Math.max(maxR, Math.hypot(B.pos[i], B.pos[i + 2])); }
  const s = 1 / maxY;
  for (let i = 0; i < B.pos.length; i++) B.pos[i] *= s;
  g.setAttribute('position', new THREE.Float32BufferAttribute(B.pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(B.nrm, 3));
  g.setAttribute('aKind', new THREE.Float32BufferAttribute(B.kind, 1));
  g.setAttribute('aLvl', new THREE.Float32BufferAttribute(B.lvl, 1));
  return { geo: g, radius: maxR * s, wood };
}

const VERT_HEADER = /* glsl */ `
attribute vec3 iPos;
attribute vec4 iShape;  // height, crown radius, seed, evergreen
uniform float uLeaf;
attribute float aKind;  // 0 wood, 1 leaves, 2 needles
attribute float aLvl;   // 0 trunk .. 4 leaf
uniform float uTemplR;
varying float vKind; varying float vLvl; varying vec4 vShape; varying float vRel;
`;

const TRANSFORM = /* glsl */ `
{
  float th = iShape.x, tr = iShape.y, seed = iShape.z;
  // the form's own spread, stretched toward the crown the LiDAR measured (within reason)
  float sx = th * clamp(tr / max(uTemplR * th, 0.1), 0.65, 1.5);
  vec3 p = position * vec3(sx, th, sx);
  // leaves only in season: out of season the leaf clumps collapse to a point below ground
  if (aKind > 0.5 && aKind < 1.5 && uLeaf < 0.03) p = vec3(0.0, -50.0, 0.0);
  // sway: more toward the top and the twigs, each tree on its own beat
  float h01 = position.y;
  float sw = h01 * h01 * (0.4 + aLvl * 0.18);
  vec2 gust = uWind * (0.006 + 0.004 * sin(uTime * 0.37 + iPos.x * 0.013));
  p.xz += gust * th * sw * (0.7 + 0.3 * sin(uTime * (1.3 + seed) + seed * 40.0 + iPos.z * 0.05 + aLvl));
  float a = seed * 6.2831;
  p.xz = mat2(cos(a), -sin(a), sin(a), cos(a)) * p.xz;
  transformed = p + iPos;
  vKind = aKind; vLvl = aLvl; vShape = iShape; vRel = h01;
}
`;

const FRAG_HEADER = /* glsl */ `varying float vKind; varying float vLvl; varying vec4 vShape; varying float vRel;`;

const COLOR = /* glsl */ `
{
  vec3 bwN = normalize(transpose(mat3(viewMatrix)) * vNormal);
  float seed = vShape.z;
  float h1 = fract(seed * 13.7), h2 = fract(seed * 71.3);
  vec3 c;
  if (vKind < 0.5) {
    // bark: dark grey-brown; pines warmer
    c = vShape.w > 0.5 ? vec3(0.11, 0.08, 0.065) : vec3(0.085, 0.078, 0.072);
    c *= 0.8 + 0.4 * bwNoise(vBwWorld.xy * 3.0 + vBwWorld.zy * 2.0);
    c *= 0.75 + 0.35 * h1;
    // snow along the tops of limbs
    c = mix(c, vec3(0.8, 0.82, 0.86), uSnow * 0.6 * smoothstep(0.4, 0.9, bwN.y) * step(0.5, vLvl));
  } else if (vKind > 1.5) {
    c = mix(vec3(0.02, 0.045, 0.025), vec3(0.04, 0.065, 0.03), h1) * (0.75 + 0.4 * vRel);
    c = mix(c, vec3(0.78, 0.8, 0.84), uSnow * 0.5 * smoothstep(0.2, 0.8, bwN.y));
  } else {
    vec3 summer = mix(vec3(0.045, 0.1, 0.025), vec3(0.08, 0.13, 0.035), h1);
    vec3 autumn = h2 < 0.33 ? vec3(0.45, 0.12, 0.03) : h2 < 0.66 ? vec3(0.5, 0.3, 0.04) : vec3(0.3, 0.17, 0.06);
    c = mix(summer, autumn, uAutumn) * (0.75 + 0.4 * vRel);
  }
  diffuseColor.rgb = c * mix(1.0, 0.8, uWet);
}
`;

/** Leaves and needles are lace: a crown you can partly see through. */
const LACE = /* glsl */ `
  if (vKind > 0.5) {
    float cover = vKind > 1.5 ? 0.78 : mix(0.0, 0.9, uLeaf);
    float n = bwNoise(vBwWorld.xz * 5.0 + vBwWorld.y * 3.7 + vShape.z * 40.0) * 0.6 + bwNoise(vBwWorld.xy * 11.0) * 0.4;
    if (n > cover) discard;
  }
`;

export interface BranchTreeData { x: Float32Array; y: Float32Array; z: Float32Array; h: Float32Array; r: Float32Array; seed: Float32Array; ever: Uint8Array; count: number }

export class BranchTrees {
  readonly group = new THREE.Group();
  private meshes: { mesh: THREE.Mesh; geo: THREE.InstancedBufferGeometry; iPos: THREE.InstancedBufferAttribute; iShape: THREE.InstancedBufferAttribute; ever: boolean; wood: number }[] = [];
  /** Within this distance a broadleaf gets its finest twigs; beyond, a form one division coarser (they would be
   *  thinner than a pixel there: costly, and they crawl as the view moves). */
  private readonly lodDist = 48;
  private broadLo: number[] = [];
  private leafy = -1;
  private sigs: number[] = [];
  private grid = new Map<string, number[]>();
  private readonly cell = 40;
  private lastX = 1e9; private lastY = 0; private lastZ = 1e9;
  private broad: number[] = []; private pine: number[] = [];

  constructor(private d: BranchTreeData, readonly radius: number, capacity: number, detail: number) {
    this.group.name = 'branch-trees';
    for (let i = 0; i < d.count; i++) {
      const k = `${Math.floor(d.x[i] / this.cell)},${Math.floor(d.z[i] / this.cell)}`;
      let l = this.grid.get(k);
      if (!l) this.grid.set(k, (l = []));
      l.push(i);
    }
    const forms = [
      ...[1, 2, 3, 4, 5, 6].map((s) => ({ ...growBroadleaf(s, detail), ever: false, lo: false })),
      ...[1, 2, 3].map((s) => ({ ...growPine(s), ever: true, lo: false })),
      ...[1, 2, 3, 4, 5, 6].map((s) => ({ ...growBroadleaf(s, Math.max(2, detail - 1)), ever: false, lo: true })),
    ];
    forms.forEach((f, idx) => {
      const geo = new THREE.InstancedBufferGeometry();
      for (const n of ['position', 'normal', 'aKind', 'aLvl']) geo.setAttribute(n, f.geo.getAttribute(n));
      const iPos = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3).setUsage(THREE.DynamicDrawUsage);
      const iShape = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4).setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute('iPos', iPos);
      geo.setAttribute('iShape', iShape);
      geo.instanceCount = 0;
      const templR = { value: f.radius };
      const m = this.material();
      const base = m.onBeforeCompile;
      m.onBeforeCompile = (sh, r) => { base.call(m, sh, r); sh.uniforms.uTemplR = templR; };
      const dm = this.depthMaterial();
      const dbase = dm.onBeforeCompile;
      dm.onBeforeCompile = (sh, r) => { dbase.call(dm, sh, r); sh.uniforms.uTemplR = templR; };
      const mesh = new THREE.Mesh(geo, m);
      mesh.customDepthMaterial = dm;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      this.group.add(mesh);
      this.meshes.push({ mesh, geo, iPos, iShape, ever: f.ever, wood: f.wood });
      (f.ever ? this.pine : f.lo ? this.broadLo : this.broad).push(idx);
    });
  }

  private material() {
    const m = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, metalness: 0, side: THREE.DoubleSide });
    patchMaterial(m, {
      vertexHeader: VERT_HEADER,
      vertexNormal: 'float bwA = iShape.z * 6.2831; objectNormal.xz = mat2(cos(bwA), -sin(bwA), sin(bwA), cos(bwA)) * objectNormal.xz;',
      vertexBegin: TRANSFORM,
      fragmentHeader: FRAG_HEADER,
      fragmentColor: LACE + COLOR,
    }, 'branch-tree');
    return m;
  }

  private depthMaterial() {
    const m = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
    m.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, U);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', `#include <common>\nuniform float uTime;\nuniform vec2 uWind;\n${VERT_HEADER}`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>\n${TRANSFORM}`);
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>\n${NOISE_GLSL}\nuniform float uLeaf;\n${FRAG_HEADER}`)
        .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>\nif (vKind > 0.5 && vKind < 1.5 && uLeaf < 0.05) discard;`);
    };
    m.customProgramCacheKey = () => 'branch-tree-depth';
    return m;
  }

  /** Re-chooses the trees near the camera when it has moved far enough; true if the set changed. */
  update(camera: THREE.Camera): boolean {
    // bare season: draw only the wood of the broadleaves
    const leafy = U.uLeaf.value >= 0.03 ? 1 : 0;
    if (leafy !== this.leafy) {
      this.leafy = leafy;
      for (const m of this.meshes) if (!m.ever) m.geo.drawRange.count = leafy ? Infinity : m.wood;
    }
    const cx = camera.position.x, cy = camera.position.y, cz = camera.position.z;
    if (Math.hypot(cx - this.lastX, cy - this.lastY, cz - this.lastZ) < 8) return false;
    this.lastX = cx; this.lastY = cy; this.lastZ = cz;
    const R = this.radius, R2 = R * R, d = this.d;
    const nm = this.meshes.length;
    const counts = new Array(nm).fill(0), sig = new Array(nm).fill(0);
    const cap = this.meshes[0].iPos.count;
    const picked: number[][] = Array.from({ length: nm }, () => []);
    const c0x = Math.floor((cx - R) / this.cell), c1x = Math.floor((cx + R) / this.cell);
    const c0z = Math.floor((cz - R) / this.cell), c1z = Math.floor((cz + R) / this.cell);
    for (let gx = c0x; gx <= c1x; gx++) for (let gz = c0z; gz <= c1z; gz++) {
      for (const i of this.grid.get(`${gx},${gz}`) ?? []) {
        // true distance, as the far mesh measures it (trees.ts), so from high above there are none
        const dx = d.x[i] - cx, dy = d.y[i] - cy, dz = d.z[i] - cz;
        if (dx * dx + dy * dy + dz * dz > R2) continue;
        const pool = d.ever[i] ? this.pine : dx * dx + dy * dy + dz * dz < this.lodDist * this.lodDist ? this.broad : this.broadLo;
        const mi = pool[Math.floor(d.seed[i] * 997) % pool.length];
        if (counts[mi] >= cap) continue;
        picked[mi].push(i);
        counts[mi]++;
        sig[mi] = (sig[mi] * 31 + i + 1) % 2147483647;
      }
    }
    // upload only the forms whose trees changed, and only the part in use: re-sending every buffer whenever the
    // camera moved a few metres stalled the GPU driver and forced a shadow redraw each time
    let changed = false;
    this.meshes.forEach((m, mi) => {
      if (sig[mi] === this.sigs[mi] && counts[mi] === m.geo.instanceCount) return;
      this.sigs[mi] = sig[mi];
      changed = true;
      const ids = picked[mi];
      ids.forEach((i, k) => {
        m.iPos.setXYZ(k, d.x[i], d.y[i], d.z[i]);
        m.iShape.setXYZW(k, d.h[i], d.r[i], d.seed[i], d.ever[i]);
      });
      m.geo.instanceCount = ids.length;
      if (!ids.length) return;
      m.iPos.clearUpdateRanges(); m.iPos.addUpdateRange(0, ids.length * 3); m.iPos.needsUpdate = true;
      m.iShape.clearUpdateRanges(); m.iShape.addUpdateRange(0, ids.length * 4); m.iShape.needsUpdate = true;
    });
    return changed;
  }
}
