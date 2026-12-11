import * as THREE from 'three';
import type { Trees } from '../data/campus.ts';
import type { Surface } from './ground.ts';
import { NOISE_GLSL, U, patchMaterial } from './shared.ts';
import { BranchTrees } from './branchTrees.ts';

/**
 * Trees where the LiDAR found crowns, at their measured height and spread. The survey flew leaf-off, so crowns
 * that still stopped the laser are taken for evergreens (pitch and white pine); the rest are oaks and maples that
 * leaf, turn and drop with the real season.
 *
 * Two levels of detail: detailed trees in cells near the camera, and one light mesh for all the rest. The vertex
 * shader collapses each tree in whichever of the two it should not be drawn in, so the switch is per tree.
 */

const TREE_VERT_HEADER = /* glsl */ `
attribute vec3 iPos;    // x, ground y, z
attribute vec4 iShape;  // height, crown radius, seed, evergreen
attribute float aPart;  // 0 trunk, 1 crown
uniform float uNearDist;
varying float vPart; varying vec4 vShape; varying vec3 vLocal; varying float vRel;
`;

/** Turns the unit tree into this one; shared by the colour and shadow materials. */
const TREE_TRANSFORM = /* glsl */ `
{
  float th = iShape.x, tr = iShape.y, seed = iShape.z, ever = iShape.w;
  float crownH = ever > 0.5 ? th * 0.8 : th * 0.62;
  float crownR = ever > 0.5 ? tr * 0.75 : tr;
  vec3 p = position;
  vLocal = position;
  if (aPart < 0.5) {
    float trunkR = clamp(th * 0.011, 0.1, 0.45);
    p.xz *= trunkR;
    p.y *= th - crownH * 0.55;
    vRel = 0.0;
  } else {
    vec3 c = position;
    if (ever > 0.5) { float t = c.y * 0.5 + 0.5; c.xz *= mix(1.15, 0.08, pow(t, 0.9)); }
    p = vec3(c.x * crownR, (c.y * 0.5 + 0.5) * crownH + (th - crownH), c.z * crownR);
    vRel = c.y * 0.5 + 0.5;
  }
  // sway in the wind: more at the top, each tree on its own beat
  float sw = p.y / th; sw *= sw;
  vec2 gust = uWind * (0.012 + 0.006 * sin(uTime * 0.37 + iPos.x * 0.013));
  p.xz += gust * th * sw * (0.7 + 0.3 * sin(uTime * (1.3 + seed) + seed * 40.0 + iPos.z * 0.05));
  float a = seed * 6.2831;
  p.xz = mat2(cos(a), -sin(a), sin(a), cos(a)) * p.xz;
  transformed = p + iPos;
  // true distance, so from high above every tree is a far one
  float d = distance(iPos, cameraPosition);
#ifdef TREE_NEAR
  if (d > uNearDist) transformed = iPos;
#else
  if (d <= uNearDist) transformed = iPos;
#endif
  vPart = aPart; vShape = iShape;
}
`;

function unitGeometry(near: boolean): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const crown = new THREE.IcosahedronGeometry(1, near ? 3 : 0);
  // lumpy crowns: push vertices in and out a little
  const p = crown.attributes.position as THREE.BufferAttribute;
  const v = new THREE.Vector3();
  if (near) {
    for (let i = 0; i < p.count; i++) {
      v.fromBufferAttribute(p, i);
      const k = 0.9 + 0.16 * Math.sin(v.x * 4.1 + v.y * 2.3) * Math.cos(v.z * 3.7 - v.y * 1.9);
      v.multiplyScalar(k);
      p.setXYZ(i, v.x, v.y, v.z);
    }
  }
  crown.deleteAttribute('uv');
  crown.computeVertexNormals();
  crown.setAttribute('aPart', new THREE.Float32BufferAttribute(new Float32Array(p.count).fill(1), 1));
  parts.push(crown.index ? crown.toNonIndexed() : crown);
  if (near) {
    const trunk = new THREE.CylinderGeometry(0.7, 1, 1, 6, 1, true).translate(0, 0.5, 0);
    trunk.deleteAttribute('uv');
    trunk.setAttribute('aPart', new THREE.Float32BufferAttribute(new Float32Array(trunk.attributes.position.count).fill(0), 1));
    parts.push(trunk.toNonIndexed());
  }
  // merge
  const out = new THREE.BufferGeometry();
  for (const name of ['position', 'normal', 'aPart']) {
    const arrs = parts.map((g) => g.getAttribute(name).array as Float32Array);
    const size = parts[0].getAttribute(name).itemSize;
    const total = arrs.reduce((s, a) => s + a.length, 0);
    const m = new Float32Array(total);
    let o = 0;
    for (const a of arrs) { m.set(a, o); o += a.length; }
    out.setAttribute(name, new THREE.BufferAttribute(m, size));
  }
  return out;
}

const TREE_FRAG_HEADER = /* glsl */ `
varying float vPart; varying vec4 vShape; varying vec3 vLocal; varying float vRel;
`;

/** Bare deciduous crowns are lace: most of the shell is cut away, so the branches' tracery shows and light comes through. */
const TREE_LACE = /* glsl */ `
  if (vPart > 0.5 && vShape.w < 0.5) {
#ifdef TREE_NEAR
    float cover = mix(0.36, 1.02, uLeaf);
    float lace = bwNoise(vLocal.xz * 9.0 + vLocal.y * 6.0 + vShape.z * 50.0) * 0.55 + bwNoise(vLocal.xy * 21.0 + vShape.z * 20.0) * 0.45;
#else
    // a bare crown is open tracery from the ground nearby; from far off or high above, the twigs of a whole wood
    // merge into a soft grey-brown mass with the floor glimpsed through it, not a sieve
    float farK = smoothstep(180.0, 650.0, distance(vBwWorld, cameraPosition));
    float cover = mix(mix(0.34, 0.64, farK), 1.02, uLeaf);
    // fixed to the tree, not the screen: a per-pixel random cut made every far crown fizz as the view moved
    float lace = bwNoise(vLocal.xz * 3.0 + vLocal.y * 2.0 + vShape.z * 50.0) * 0.55 + bwNoise(vLocal.xz * 7.0 - vLocal.y * 5.0 + vShape.z * 9.0) * 0.45;
#endif
    if (lace > cover) discard;
  }
`;

const TREE_COLOR = /* glsl */ `
{
  float seed = vShape.z, ever = vShape.w;
  vec3 c;
  float h1 = fract(seed * 13.7), h2 = fract(seed * 71.3);
  if (vPart < 0.5) {
    c = vec3(0.07, 0.055, 0.045) * (0.8 + 0.4 * h1);
  } else if (ever > 0.5) {
    c = mix(vec3(0.025, 0.055, 0.03), vec3(0.05, 0.075, 0.035), h1);
  } else {
    vec3 summer = mix(vec3(0.045, 0.1, 0.025), vec3(0.08, 0.13, 0.035), h1);
    vec3 autumn = h2 < 0.33 ? vec3(0.45, 0.12, 0.03) : h2 < 0.66 ? vec3(0.5, 0.3, 0.04) : vec3(0.3, 0.17, 0.06);
#ifdef TREE_NEAR
    vec3 bare = vec3(0.11, 0.095, 0.085) * (0.85 + 0.3 * h2);
#else
    // twigs against the sky are grey; a whole wood over leaf litter, from afar, takes the floor's tone
    float farC = smoothstep(180.0, 650.0, distance(vBwWorld, cameraPosition));
    vec3 bare = mix(vec3(0.11, 0.095, 0.085), vec3(0.118, 0.095, 0.074), farC) * (0.88 + 0.24 * h2);
#endif
    c = mix(summer, autumn, uAutumn);
    c = mix(bare, c, smoothstep(0.15, 0.6, uLeaf));
  }
  // light reaches the outside of a crown more than its heart
  c *= 0.72 + 0.4 * vRel;
  // snow on the upper side of evergreen boughs and on branches
  float sn = uSnow * (ever > 0.5 ? 0.7 : 0.35) * smoothstep(0.3, 0.9, vRel) * step(0.5, vPart);
  c = mix(c, vec3(0.8, 0.82, 0.86), sn);
  c *= mix(1.0, 0.8, uWet);
  diffuseColor.rgb = c;
}
`;

export class TreeSystem {
  readonly group = new THREE.Group();
  private uniforms = { uNearDist: { value: 420 } };

  private branches!: BranchTrees;

  constructor(trees: Trees, surface: Surface, opts: { nearDist: number; keep: number; extent: number[]; capacity?: number; detail?: number }) {
    this.group.name = 'trees';
    this.uniforms.uNearDist.value = opts.nearDist;
    const nearGeo = unitGeometry(true);
    const farGeo = unitGeometry(false);
    const CELL = 340;
    const [x0, , z0] = opts.extent;
    const cells = new Map<string, number[]>();
    const all: number[] = [];
    for (let i = 0; i < trees.count; i++) {
      // on small screens drop a share of the trees, keeping the tallest
      const seed = (Math.sin(i * 12.9898) * 43758.5453) % 1;
      if (opts.keep < 1 && Math.abs(seed) > opts.keep && trees.h[i] < 18) continue;
      all.push(i);
      const k = `${Math.floor((trees.x[i] - x0) / CELL)},${Math.floor((trees.z[i] - z0) / CELL)}`;
      let c = cells.get(k);
      if (!c) cells.set(k, (c = []));
      c.push(i);
    }
    const attrs = (ids: number[]) => {
      const pos = new Float32Array(ids.length * 3), shape = new Float32Array(ids.length * 4);
      ids.forEach((i, j) => {
        pos[j * 3] = trees.x[i]; pos[j * 3 + 1] = surface.at(trees.x[i], trees.z[i]) - 0.2; pos[j * 3 + 2] = trees.z[i];
        const seed = Math.abs((Math.sin(i * 78.233 + 1.7) * 43758.5453) % 1);
        shape[j * 4] = trees.h[i]; shape[j * 4 + 1] = trees.r[i]; shape[j * 4 + 2] = seed;
        shape[j * 4 + 3] = trees.dens[i] > 0.8 + (seed - 0.5) * 0.06 ? 1 : 0;
      });
      return { pos, shape };
    };
    const mkMesh = (geo: THREE.BufferGeometry, ids: number[], near: boolean) => {
      const g = new THREE.InstancedBufferGeometry();
      g.setAttribute('position', geo.getAttribute('position'));
      g.setAttribute('normal', geo.getAttribute('normal'));
      g.setAttribute('aPart', geo.getAttribute('aPart'));
      const { pos, shape } = attrs(ids);
      g.setAttribute('iPos', new THREE.InstancedBufferAttribute(pos, 3));
      g.setAttribute('iShape', new THREE.InstancedBufferAttribute(shape, 4));
      g.instanceCount = ids.length;
      // bounds for culling: the cell, up to the tallest tree
      let minx = Infinity, minz = Infinity, maxx = -Infinity, maxz = -Infinity, miny = Infinity, maxy = -Infinity;
      for (let j = 0; j < ids.length; j++) {
        minx = Math.min(minx, pos[j * 3]); maxx = Math.max(maxx, pos[j * 3]);
        minz = Math.min(minz, pos[j * 3 + 2]); maxz = Math.max(maxz, pos[j * 3 + 2]);
        miny = Math.min(miny, pos[j * 3 + 1]); maxy = Math.max(maxy, pos[j * 3 + 1] + shape[j * 4]);
      }
      g.boundingBox = new THREE.Box3(new THREE.Vector3(minx - 10, miny, minz - 10), new THREE.Vector3(maxx + 10, maxy, maxz + 10));
      g.boundingSphere = g.boundingBox.getBoundingSphere(new THREE.Sphere());
      const mesh = new THREE.Mesh(g, near ? this.nearMat : this.farMat);
      mesh.customDepthMaterial = near ? this.nearDepth : this.farDepth;
      mesh.castShadow = near;
      mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      return { mesh, cx: (minx + maxx) / 2, cz: (minz + maxz) / 2 };
    };
    this.nearMat = this.material(true);
    this.farMat = this.material(false);
    this.nearDepth = this.depthMaterial(true);
    this.farDepth = this.depthMaterial(false);
    void nearGeo;
    // the far mesh in cells, so the ones out of view are not drawn at all
    for (const ids of cells.values()) this.group.add(mkMesh(farGeo, ids, false).mesh);
    // near the camera: trees with trunks, limbs and twigs (branchTrees.ts); the far mesh hides them
    const { pos: fp, shape: fs } = attrs(all);
    const n = all.length;
    const bd = { x: new Float32Array(n), y: new Float32Array(n), z: new Float32Array(n), h: new Float32Array(n), r: new Float32Array(n), seed: new Float32Array(n), ever: new Uint8Array(n), count: n };
    for (let i = 0; i < n; i++) {
      bd.x[i] = fp[i * 3]; bd.y[i] = fp[i * 3 + 1]; bd.z[i] = fp[i * 3 + 2];
      bd.h[i] = fs[i * 4]; bd.r[i] = fs[i * 4 + 1]; bd.seed[i] = fs[i * 4 + 2]; bd.ever[i] = fs[i * 4 + 3];
    }
    this.branches = new BranchTrees(bd, opts.nearDist, opts.capacity ?? 3000, opts.detail ?? 4);
    this.group.add(this.branches.group);
  }

  private nearMat!: THREE.MeshStandardMaterial;
  private farMat!: THREE.MeshStandardMaterial;
  private nearDepth!: THREE.MeshDepthMaterial;
  private farDepth!: THREE.MeshDepthMaterial;

  private material(near: boolean) {
    // double-sided: through a bare crown's lace you see its far side
    const m = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.85, metalness: 0, side: THREE.DoubleSide });
    if (near) m.defines = { TREE_NEAR: '' };
    patchMaterial(m, {
      uniforms: this.uniforms,
      vertexHeader: TREE_VERT_HEADER,
      vertexNormal: /* glsl */ `
        {
          float ever = iShape.w, th = iShape.x;
          float crownH = ever > 0.5 ? th * 0.8 : th * 0.62;
          float crownR = ever > 0.5 ? iShape.y * 0.75 : iShape.y;
          if (aPart > 0.5) objectNormal = normalize(vec3(objectNormal.x / crownR, objectNormal.y / (crownH * 0.5), objectNormal.z / crownR) + vec3(0.0, ever > 0.5 ? 0.6 : 0.25, 0.0));
          float a = iShape.z * 6.2831;
          objectNormal.xz = mat2(cos(a), -sin(a), sin(a), cos(a)) * objectNormal.xz;
        }`,
      vertexBegin: TREE_TRANSFORM,
      fragmentHeader: TREE_FRAG_HEADER,
      fragmentColor: TREE_LACE + TREE_COLOR,
    }, near ? 'tree-near' : 'tree-far');
    return m;
  }

  private depthMaterial(near: boolean) {
    const m = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
    if (near) m.defines = { TREE_NEAR: '' };
    m.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, U, this.uniforms);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', `#include <common>\n${NOISE_GLSL}\nuniform float uTime;\nuniform vec2 uWind;\n${TREE_VERT_HEADER}`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>\n${TREE_TRANSFORM}`);
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>\n${NOISE_GLSL}\nuniform float uLeaf;\n${TREE_FRAG_HEADER}`)
        .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>\n${TREE_LACE}`);
    };
    m.customProgramCacheKey = () => 'tree-depth-' + near;
    return m;
  }

  /** Shows the detailed trees near the camera; the far mesh takes the rest. True if the near set changed. */
  update(camera: THREE.Camera): boolean {
    return this.branches.update(camera);
  }
}
