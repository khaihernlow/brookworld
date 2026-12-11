import * as THREE from 'three';
import type { Area, CampusDoc, Heightfield, Line } from '../data/campus.ts';
import { patchMaterial } from './shared.ts';

/**
 * The ground: terrain from the LiDAR bare-earth model, surfaced from OpenStreetMap through mask textures
 * (asphalt, paving, lawn, forest floor, water, track, turf, sand) and a pool-of-light map for the street lamps.
 */

export interface GroundOptions { meshRes: number; maskRes: number; anisotropy: number }

/** A coarser heightfield that is exactly the rendered surface, for placing things on it. */
export class Surface {
  readonly nx: number; readonly nz: number; readonly h: Float32Array;
  constructor(readonly src: Heightfield, readonly res: number, readonly x0: number, readonly z0: number, x1: number, z1: number) {
    this.nx = Math.floor((x1 - x0) / res) + 1;
    this.nz = Math.floor((z1 - z0) / res) + 1;
    this.h = new Float32Array(this.nx * this.nz);
    for (let r = 0; r < this.nz; r++) for (let c = 0; c < this.nx; c++) {
      const x = x0 + c * res, z = z0 + r * res;
      // average a small footprint so the coarse surface does not alias the 2 m model
      const o = res * 0.35;
      this.h[r * this.nx + c] = (src.at(x, z) * 2 + src.at(x - o, z) + src.at(x + o, z) + src.at(x, z - o) + src.at(x, z + o)) / 6;
    }
  }
  at(x: number, z: number): number {
    let fx = (x - this.x0) / this.res, fz = (z - this.z0) / this.res;
    fx = Math.min(Math.max(fx, 0), this.nx - 1.0001);
    fz = Math.min(Math.max(fz, 0), this.nz - 1.0001);
    const c = Math.floor(fx), r = Math.floor(fz), tx = fx - c, tz = fz - r, n = this.nx, h = this.h;
    const i = r * n + c;
    // match the mesh's triangulation (diagonal from (c+1,r) to (c,r+1))
    if (tx + tz <= 1) return h[i] + (h[i + 1] - h[i]) * tx + (h[i + n] - h[i]) * tz;
    return h[i + n + 1] + (h[i + n] - h[i + n + 1]) * (1 - tx) + (h[i + 1] - h[i + n + 1]) * (1 - tz);
  }
}

function strokeLine(ctx: CanvasRenderingContext2D, p: number[], toPx: (x: number, z: number) => [number, number]) {
  ctx.beginPath();
  for (let i = 0; i < p.length; i += 2) {
    const [x, y] = toPx(p[i], p[i + 1]);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.stroke();
}

function fillRings(ctx: CanvasRenderingContext2D, rings: number[][], toPx: (x: number, z: number) => [number, number]) {
  ctx.beginPath();
  for (const r of rings) {
    for (let i = 0; i < r.length; i += 2) {
      const [x, y] = toPx(r[i], r[i + 1]);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.closePath();
  }
  ctx.fill('evenodd');
}

const LAYERS: Record<string, [number, number]> = {
  // area kind -> [texture, channel]
  parking: [0, 0], court: [0, 0],
  plaza: [0, 1], platform: [0, 1],
  grass: [0, 2], pitch: [0, 2],
  wood: [1, 0], wetland: [1, 0],
  water: [1, 1],
  track: [1, 2],
  turf: [2, 0], sand: [2, 1], construction: [2, 1],
};

function buildMasks(doc: CampusDoc, res: number) {
  const [x0, x1, z0, z1] = doc.extent;
  const w = Math.ceil((x1 - x0) / res), h = Math.ceil((z1 - z0) / res);
  const toPx = (x: number, z: number): [number, number] => [(x - x0) / res, (z - z0) / res];
  const canvases = [0, 1, 2].map(() => {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    return { c, ctx };
  });
  const chan = ['#ff0000', '#00ff00', '#0000ff'];
  const byKind = (k: string) => doc.areas.filter((a: Area) => a.k === k);
  // areas first, larger before smaller does not matter: each layer is its own channel
  for (const [k, [t, ch]] of Object.entries(LAYERS)) {
    const ctx = canvases[t].ctx;
    ctx.fillStyle = chan[ch];
    for (const a of byKind(k)) fillRings(ctx, [a.r, ...(a.h ?? [])], toPx);
  }
  // roads and most paths (asphalt), paved paths (paving); tracks and unpaved paths are left as ground
  const unpaved = new Set(['dirt', 'ground', 'grass', 'gravel', 'unpaved', 'sand', 'earth', 'mud', 'woodchips', 'fine_gravel', 'compacted']);
  const a0 = canvases[0].ctx;
  for (const l of doc.lines as Line[]) {
    if (l.tunnel) continue;
    if (l.k === 'road' && !(l.s && unpaved.has(l.s))) {
      a0.strokeStyle = chan[0];
      a0.lineWidth = Math.max(1, l.w / res);
      strokeLine(a0, l.p, toPx);
    } else if (l.k === 'foot' && !(l.s && unpaved.has(l.s))) {
      // untagged campus footpaths are asphalt (every one photographed round Roth Pond is); pavers where mapped so
      a0.strokeStyle = !l.s || l.s === 'asphalt' || l.s === 'paved' ? chan[0] : chan[1];
      a0.lineWidth = Math.max(0.8, l.w / res);
      strokeLine(a0, l.p, toPx);
    } else if (l.k === 'stream') {
      const c1 = canvases[1].ctx;
      c1.strokeStyle = chan[1];
      c1.lineWidth = Math.max(1, l.w / res);
      strokeLine(c1, l.p, toPx);
    } else if (l.k === 'rail') {
      const c2 = canvases[2].ctx; // ballast
      c2.strokeStyle = chan[2];
      c2.lineWidth = Math.max(1, l.w / res);
      strokeLine(c2, l.p, toPx);
    } else if ((l.k === 'foot' || l.k === 'track') && l.s && unpaved.has(l.s)) {
      const c2 = canvases[2].ctx; // dirt path
      c2.strokeStyle = chan[1];
      c2.lineWidth = Math.max(0.8, l.w / res);
      strokeLine(c2, l.p, toPx);
    }
  }
  return { canvases: canvases.map((c) => c.c), w, h };
}

/** Street lamps: OpenStreetMap's, plus representative ones along campus roads and paths where none are mapped. */
export function lampPositions(doc: CampusDoc): [number, number][] {
  const out: [number, number][] = doc.lamps.map((p) => [p[0], p[1]]);
  const grid = new Map<string, boolean>();
  const key = (x: number, z: number) => `${Math.round(x / 18)},${Math.round(z / 18)}`;
  for (const p of out) grid.set(key(p[0], p[1]), true);
  const lit = new Set(['primary', 'secondary', 'tertiary', 'residential', 'unclassified', 'service', 'footway', 'pedestrian', 'living_street']);
  for (const l of doc.lines) {
    if (!lit.has(l.c) || l.tunnel || l.s === 'dirt' || l.s === 'ground') continue;
    const spacing = l.k === 'foot' ? 34 : l.c === 'residential' || l.c === 'unclassified' ? 65 : 40;
    const off = l.k === 'foot' ? 1.2 : l.w / 2 + 0.8;
    let carry = spacing * 0.5, side = 1;
    for (let i = 0; i + 3 < l.p.length; i += 2) {
      const ax = l.p[i], az = l.p[i + 1], bx = l.p[i + 2], bz = l.p[i + 3];
      const len = Math.hypot(bx - ax, bz - az);
      if (len < 0.01) continue;
      const dx = (bx - ax) / len, dz = (bz - az) / len;
      let t = carry;
      while (t < len) {
        const x = ax + dx * t - dz * off * side, z = az + dz * t + dx * off * side;
        const k = key(x, z);
        if (!grid.has(k)) { grid.set(k, true); out.push([x, z]); }
        side = l.k === 'foot' ? 1 : -side;
        t += spacing;
      }
      carry = t - len;
    }
  }
  return out;
}

function buildLampMap(doc: CampusDoc, lamps: [number, number][], res: number) {
  const [x0, x1, z0, z1] = doc.extent;
  const w = Math.ceil((x1 - x0) / res), h = Math.ceil((z1 - z0) / res);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, w, h);
  ctx.globalCompositeOperation = 'lighter';
  const R = 10 / res;
  const sprite = document.createElement('canvas');
  const S = Math.max(8, Math.ceil(R * 2));
  sprite.width = sprite.height = S;
  const sc = sprite.getContext('2d')!;
  const g = sc.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  // an inverse-square pool, softened under the fixture
  for (let i = 0; i <= 8; i++) {
    const t = i / 8, d = t * 10, v = 1 / (1 + (d * d) / 9) * (1 - t * t);
    g.addColorStop(t, `rgba(255,${Math.round(214 + 20 * (1 - t))},${Math.round(170 + 40 * (1 - t))},${v.toFixed(3)})`);
  }
  sc.fillStyle = g;
  sc.fillRect(0, 0, S, S);
  for (const [x, z] of lamps) ctx.drawImage(sprite, (x - x0) / res - S / 2, (z - z0) / res - S / 2);
  return c;
}

const GROUND_FRAG_HEADER = /* glsl */ `
uniform sampler2D uMaskA, uMaskB, uMaskC, uLampMap;
uniform vec4 uExtent; // x0, z0, 1/w, 1/h
uniform float uDormant;
varying vec3 vBwNormal;
float bwSurfRough = 0.9;
float bwPuddle = 0.0;
float maskEdge(float v) { float f = fwidth(v) * 0.75 + 0.02; return smoothstep(0.5 - f, 0.5 + f, v); }
`;

const GROUND_FRAG_COLOR = /* glsl */ `
{
  vec2 xz = vBwWorld.xz;
  vec2 uv = (xz - uExtent.xy) * uExtent.zw;
  // beyond the baked area: woods and fields, no surfaces smeared from the edge
  float inside = step(0.0, uv.x) * step(uv.x, 1.0) * step(0.0, uv.y) * step(uv.y, 1.0);
  vec3 mA = texture2D(uMaskA, uv).rgb * inside;
  vec3 mB = texture2D(uMaskB, uv).rgb * inside + vec3(1.0 - inside, 0.0, 0.0);
  vec3 mC = texture2D(uMaskC, uv).rgb * inside;
  float dist = length(vBwWorld - cameraPosition);
  float n1 = bwNoise(xz * 0.9), n2 = bwNoise(xz * 0.13 + 7.0), n3 = bwNoise(xz * 4.1 + 3.0), n4 = bwNoise(xz * 0.031 + 1.0);
  float edgeN = (n2 - 0.5) * 0.25 + (n1 - 0.5) * 0.12;
  // crisp, antialiased edges for built surfaces; ragged ones for natural ones
  float asphalt = maskEdge(mA.r);
  float paving = maskEdge(mA.g) * (1.0 - asphalt);
  float water = maskEdge(mB.g);
  float track = maskEdge(mB.b) * (1.0 - asphalt);
  float turf = maskEdge(mC.r) * (1.0 - asphalt);
  float sand = smoothstep(0.3, 0.7, mC.g + edgeN) * (1.0 - asphalt) * (1.0 - paving);
  float ballast = maskEdge(mC.b) * (1.0 - asphalt);
  float lawn = smoothstep(0.35, 0.65, mA.b + edgeN) * (1.0 - asphalt) * (1.0 - paving) * (1.0 - track) * (1.0 - turf);
  float wood = smoothstep(0.3, 0.7, mB.r + edgeN * 1.5) * (1.0 - asphalt) * (1.0 - paving) * (1.0 - lawn);
  float slope = 1.0 - vBwNormal.y;

  // natural ground (unmapped): rough grass and leaf litter, varying at a few scales
  vec3 dormant = vec3(0.075, 0.105, 0.045);
  vec3 summer = vec3(0.085, 0.13, 0.045);
  vec3 grassC = mix(dormant, summer, uLeaf) * (0.8 + 0.4 * n2) * (0.85 + 0.3 * n3);
  grassC = mix(grassC, vec3(0.19, 0.14, 0.07), uAutumn * 0.3);
  vec3 litter = vec3(0.13, 0.095, 0.06) * (0.75 + 0.5 * n1) * (0.85 + 0.3 * n3);
  // mostly grass (Long Island lawns stay green into December), with drifts of fallen leaves
  vec3 col = mix(grassC * 0.95, litter, smoothstep(0.62, 0.88, n4 + n2 * 0.3) * 0.85);
  float rough = 0.95;
  // lawns are greener and even, mown in stripes close up
  vec3 lawnC = mix(vec3(0.07, 0.115, 0.042), vec3(0.075, 0.15, 0.04), uLeaf) * (0.88 + 0.2 * n2);
  float stripes = step(0.5, fract((xz.x * 0.8 + xz.y * 0.6) / 6.0));
  lawnC *= 1.0 + (stripes - 0.5) * 0.08 * uLeaf * smoothstep(250.0, 40.0, dist);
  col = mix(col, lawnC, lawn);
  col = mix(col, litter * vec3(0.95, 0.9, 0.85), wood);
  // sports surfaces
  col = mix(col, vec3(0.05, 0.16, 0.05) * (0.95 + 0.1 * n3), turf); rough = mix(rough, 0.75, turf);
  col = mix(col, vec3(0.36, 0.11, 0.07) * (0.92 + 0.12 * n3), track); rough = mix(rough, 0.8, track);
  col = mix(col, vec3(0.42, 0.38, 0.3) * (0.85 + 0.25 * n3), sand);
  col = mix(col, vec3(0.2, 0.19, 0.17) * (0.7 + 0.5 * n3), ballast);
  // paving: grey concrete pavers in running bond, as in the campus courtyards
  vec2 pv = xz / vec2(0.2, 0.1);
  pv.x += step(1.0, mod(floor(pv.y), 2.0)) * 0.5;
  vec2 pf = abs(fract(pv) - 0.5);
  float joint = smoothstep(0.4, 0.47, max(pf.x * 0.5 + 0.25, pf.y)) * smoothstep(60.0, 8.0, dist);
  vec3 paveC = vec3(0.33, 0.32, 0.3) * (0.88 + 0.2 * bwHash(floor(pv))) * (0.92 + 0.12 * n1) * (1.0 - joint * 0.35);
  col = mix(col, paveC, paving); rough = mix(rough, 0.82, paving);
  // asphalt: aggregate speckle, patches, the odd crack
  float crack = smoothstep(0.03, 0.0, abs(bwNoise(xz * 0.35) - 0.5)) * smoothstep(80.0, 15.0, dist);
  vec3 asphC = vec3(0.075, 0.075, 0.078) * (0.85 + 0.3 * n3) * (0.88 + 0.24 * n2) * (1.0 - crack * 0.4);
  col = mix(col, asphC, asphalt); rough = mix(rough, 0.88, asphalt);
  col = mix(col, vec3(0.06, 0.055, 0.045), water); // pond bed
  // steep banks show earth
  col = mix(col, vec3(0.16, 0.12, 0.08) * (0.8 + 0.4 * n1), smoothstep(0.35, 0.6, slope) * (1.0 - asphalt - paving));

  // rain: everything darkens, built surfaces pool in the dips
  float wetness = uWet;
  bwPuddle = smoothstep(0.62, 0.72, bwNoise(xz * 0.22) * 0.7 + n1 * 0.3) * (asphalt + paving * 0.7) * wetness;
  col *= mix(1.0, 0.62, wetness * (1.0 - water));
  col = mix(col, col * 0.5, bwPuddle);
  rough = mix(rough, rough * 0.45, wetness);
  rough = mix(rough, 0.04, bwPuddle);
  // snow: lies on everything but the ploughed roads and steep banks; trodden on paths
  float snowAmt = uSnow * smoothstep(0.55, 0.25, slope);
  float onRoad = asphalt * 0.75 + paving * 0.45;
  float cover = clamp(snowAmt * (1.0 - onRoad) + snowAmt * onRoad * smoothstep(0.55, 0.8, n2), 0.0, 1.0);
  cover *= smoothstep(0.0, 0.25, uSnow + n1 * 0.15);
  vec3 snowC = vec3(0.86, 0.88, 0.92) * (0.93 + 0.07 * n3);
  col = mix(col, snowC, cover);
  rough = mix(rough, 0.75, cover);
  diffuseColor.rgb = col;
  bwSurfRough = rough;
}
`;

export function buildGround(doc: CampusDoc, src: Heightfield, opts: GroundOptions) {
  const [x0, x1, z0, z1] = doc.extent;
  const surface = new Surface(src, opts.meshRes, x0, z0, x1, z1);
  const group = new THREE.Group();
  group.name = 'ground';

  const masks = buildMasks(doc, opts.maskRes);
  const tex = masks.canvases.map((c) => {
    const t = new THREE.CanvasTexture(c);
    // canvas row 0 is the north edge, and so is v = 0 in the shader: no flip
    t.flipY = false;
    t.colorSpace = THREE.NoColorSpace;
    t.anisotropy = opts.anisotropy;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.generateMipmaps = true;
    return t;
  });
  const lamps = lampPositions(doc);
  const lampTex = new THREE.CanvasTexture(buildLampMap(doc, lamps, Math.max(1, opts.maskRes)));
  lampTex.colorSpace = THREE.NoColorSpace;
  lampTex.flipY = false;

  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, metalness: 0 });
  const uniforms = {
    uMaskA: { value: tex[0] }, uMaskB: { value: tex[1] }, uMaskC: { value: tex[2] }, uLampMap: { value: lampTex },
    uExtent: { value: new THREE.Vector4(x0, z0, 1 / (masks.w * opts.maskRes), 1 / (masks.h * opts.maskRes)) },
    uDormant: { value: 0 },
  };
  patchMaterial(mat, {
    uniforms,
    vertexHeader: 'varying vec3 vBwNormal;',
    vertexWorld: 'vBwNormal = normalize(mat3(modelMatrix) * objectNormal);',
    fragmentHeader: GROUND_FRAG_HEADER,
    fragmentColor: GROUND_FRAG_COLOR,
    afterRoughness: 'roughnessFactor = bwSurfRough;',
    emissive: /* glsl */ `
      {
        vec2 uvL = (vBwWorld.xz - uExtent.xy) * uExtent.zw;
        vec3 lamp = texture2D(uLampMap, uvL).rgb;
        totalEmissiveRadiance += diffuseColor.rgb * lamp * uLamps * 0.4;
        totalEmissiveRadiance += vec3(0.9, 0.95, 1.0) * diffuseColor.rgb * uFlash * 0.5;
      }`,
  }, 'ground');

  // terrain chunks
  const CH = 96; // cells per chunk side
  for (let cr = 0; cr < surface.nz - 1; cr += CH) {
    for (let cc = 0; cc < surface.nx - 1; cc += CH) {
      const nc = Math.min(CH, surface.nx - 1 - cc), nr = Math.min(CH, surface.nz - 1 - cr);
      const pos = new Float32Array((nc + 1) * (nr + 1) * 3);
      const nrm = new Float32Array((nc + 1) * (nr + 1) * 3);
      let k = 0;
      for (let r = 0; r <= nr; r++) for (let c = 0; c <= nc; c++) {
        const gc = cc + c, gr = cr + r, i = gr * surface.nx + gc;
        pos[k] = x0 + gc * surface.res; pos[k + 1] = surface.h[i]; pos[k + 2] = z0 + gr * surface.res;
        const hl = surface.h[gr * surface.nx + Math.max(gc - 1, 0)], hr = surface.h[gr * surface.nx + Math.min(gc + 1, surface.nx - 1)];
        const hu = surface.h[Math.max(gr - 1, 0) * surface.nx + gc], hd = surface.h[Math.min(gr + 1, surface.nz - 1) * surface.nx + gc];
        const n = new THREE.Vector3(hl - hr, 2 * surface.res, hu - hd).normalize();
        nrm[k] = n.x; nrm[k + 1] = n.y; nrm[k + 2] = n.z;
        k += 3;
      }
      const idx = new Uint32Array(nc * nr * 6);
      let j = 0;
      for (let r = 0; r < nr; r++) for (let c = 0; c < nc; c++) {
        const a = r * (nc + 1) + c, b = a + 1, d = a + nc + 1, e = d + 1;
        idx[j++] = a; idx[j++] = d; idx[j++] = b;
        idx[j++] = b; idx[j++] = d; idx[j++] = e;
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
      g.setIndex(new THREE.BufferAttribute(idx, 1));
      g.computeBoundingBox();
      g.computeBoundingSphere();
      const m = new THREE.Mesh(g, mat);
      m.receiveShadow = true;
      m.matrixAutoUpdate = false;
      group.add(m);
    }
  }
  group.add(buildSkirt(surface, x0, x1, z0, z1));
  return { group, surface, lamps, material: mat };
}

/**
 * Land beyond the baked area, out to the horizon: its inner edge follows the terrain's boundary at the terrain's
 * own heights, so there is no seam, and it is shaded as the wooded North Shore seen from afar.
 */
function buildSkirt(surface: Surface, x0: number, x1: number, z0: number, z1: number) {
  const N = 160;
  const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
  const hx = (x1 - x0) / 2 - surface.res * 0.5, hz = (z1 - z0) / 2 - surface.res * 0.5;
  let avg = 0;
  const inner: [number, number, number][] = [];
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2, dx = Math.cos(a), dz = Math.sin(a);
    const t = Math.min(hx / Math.abs(dx || 1e-9), hz / Math.abs(dz || 1e-9));
    const x = cx + dx * t, z = cz + dz * t, y = surface.at(x, z);
    inner.push([x, y, z]);
    avg += y / N;
  }
  const rings = [0, 400, 1500, 5000, 24000];
  const pos: number[] = [];
  for (const d of rings) {
    for (let i = 0; i < N; i++) {
      const [x, y, z] = inner[i];
      const a = (i / N) * Math.PI * 2;
      const k = Math.min(1, d / 1500);
      pos.push(x + Math.cos(a) * d, y + (avg - 4 - y) * k - (d > 5000 ? (d - 5000) * 0.0012 : 0), z + Math.sin(a) * d);
    }
  }
  const idx: number[] = [];
  for (let r = 0; r < rings.length - 1; r++) for (let i = 0; i < N; i++) {
    const a = r * N + i, b = r * N + ((i + 1) % N), c = a + N, d = b + N;
    idx.push(a, c, b, b, c, d);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  // make it face up whichever way the strip wound
  const n = g.attributes.normal as THREE.BufferAttribute;
  if (n.getY(0) < 0) {
    for (let i = 0; i < idx.length; i += 3) { const t = idx[i + 1]; idx[i + 1] = idx[i + 2]; idx[i + 2] = t; }
    g.setIndex(idx);
    g.computeVertexNormals();
  }
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.95 });
  patchMaterial(mat, {
    fragmentColor: /* glsl */ `
      {
        vec2 xz = vBwWorld.xz;
        float n1 = bwFbm(xz * 0.02, 4), n2 = bwNoise(xz * 0.15);
        vec3 bare = vec3(0.085, 0.075, 0.068) * (0.8 + 0.4 * n2);
        vec3 green = vec3(0.035, 0.07, 0.03) * (0.8 + 0.4 * n2);
        vec3 c = mix(bare, green, uLeaf);
        c = mix(c, vec3(0.03, 0.055, 0.032), smoothstep(0.62, 0.72, n1) * (1.0 - uLeaf)); // stands of pine
        c = mix(c, vec3(0.13, 0.13, 0.11), smoothstep(0.66, 0.8, bwNoise(xz * 0.004 + 3.0)) * 0.6); // clearings and towns
        c = mix(c, vec3(0.8, 0.82, 0.86), uSnow * 0.6);
        diffuseColor.rgb = c;
      }`,
  }, 'skirt');
  const m = new THREE.Mesh(g, mat);
  m.receiveShadow = true;
  m.frustumCulled = false;
  return m;
}

/** Road markings and crosswalks as thin draped ribbons. */
export function buildMarkings(doc: CampusDoc, surface: Surface) {
  const pos: number[] = [], uv: number[] = [], kind: number[] = [], idx: number[] = [];
  const ribbon = (p: number[], off: number, width: number, type: number) => {
    // resample every ~3 m so the ribbon follows the ground
    const pts: [number, number][] = [];
    for (let i = 0; i + 3 < p.length; i += 2) {
      const ax = p[i], az = p[i + 1], bx = p[i + 2], bz = p[i + 3];
      const len = Math.hypot(bx - ax, bz - az);
      const n = Math.max(1, Math.ceil(len / 3));
      for (let s = 0; s < n; s++) pts.push([ax + ((bx - ax) * s) / n, az + ((bz - az) * s) / n]);
    }
    pts.push([p[p.length - 2], p[p.length - 1]]);
    if (pts.length < 2) return;
    let along = 0;
    const base = pos.length / 3;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
      let dx = b[0] - a[0], dz = b[1] - a[1];
      const l = Math.hypot(dx, dz) || 1;
      dx /= l; dz /= l;
      if (i > 0) along += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      for (const s of [-1, 1]) {
        const o = off + (s * width) / 2;
        const x = pts[i][0] - dz * o, z = pts[i][1] + dx * o;
        pos.push(x, surface.at(x, z) + 0.05, z);
        uv.push(s, along);
        kind.push(type);
      }
      if (i > 0) {
        const q = base + (i - 1) * 2;
        idx.push(q, q + 2, q + 1, q + 1, q + 2, q + 3);
      }
    }
  };
  const major = new Set(['primary', 'secondary', 'tertiary']);
  const minor = new Set(['residential', 'unclassified']);
  for (const l of doc.lines) {
    if (l.tunnel || l.bridge) continue;
    if (l.k === 'road' && (major.has(l.c) || minor.has(l.c)) && !l.oneway) {
      if (major.has(l.c)) { ribbon(l.p, -0.12, 0.11, 0); ribbon(l.p, 0.12, 0.11, 0); } // double yellow
      else ribbon(l.p, 0, 0.11, 1); // dashed yellow
      if (major.has(l.c)) { ribbon(l.p, -(l.w / 2 - 0.35), 0.12, 2); ribbon(l.p, l.w / 2 - 0.35, 0.12, 2); } // white edges
    }
    if (l.crossing) ribbon(l.p, 0, 3.0, 3);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setAttribute('kind', new THREE.Float32BufferAttribute(kind, 1));
  g.setIndex(idx);
  g.computeVertexNormals();
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.7, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 });
  patchMaterial(mat, {
    vertexHeader: 'attribute float kind; varying float vKind; varying vec2 vMk;',
    vertexBegin: 'vKind = kind; vMk = uv;',
    fragmentHeader: 'varying float vKind; varying vec2 vMk;',
    fragmentColor: /* glsl */ `
      float a = 1.0;
      vec3 c = vec3(0.75, 0.74, 0.7);
      if (vKind < 0.5) c = vec3(0.62, 0.45, 0.08);
      else if (vKind < 1.5) { c = vec3(0.62, 0.45, 0.08); a = step(fract(vMk.y / 12.0), 0.25); }
      else if (vKind > 2.5) { a = step(0.5, fract(vMk.y / 1.0)) * step(abs(vMk.x), 0.98); }
      a *= 0.85 * (0.75 + 0.25 * bwNoise(vBwWorld.xz * 3.0));
      a *= 1.0 - uSnow * 0.9;
      a *= 1.0 - smoothstep(250.0, 600.0, length(vBwWorld - cameraPosition));
      diffuseColor = vec4(c * mix(1.0, 0.65, uWet), a);
    `,
  }, 'markings');
  const mesh = new THREE.Mesh(g, mat);
  mesh.receiveShadow = true;
  mesh.renderOrder = 1;
  return mesh;
}

/** Ponds and streams: a level surface that ripples with the wind and mirrors the sky. */
export function buildWater(doc: CampusDoc) {
  const group = new THREE.Group();
  const mat = new THREE.MeshPhysicalMaterial({ color: 0x0b1a1c, roughness: 0.06, metalness: 0, transparent: true, opacity: 0.92, ior: 1.33 });
  patchMaterial(mat, {
    afterNormal: /* glsl */ `
      {
        vec2 p = vBwWorld.xz;
        vec2 w = uWind * 0.06 * uTime;
        float e = 0.25;
        float a = bwFbm(p * 0.35 - w, 3), b = bwFbm((p + vec2(e, 0.0)) * 0.35 - w, 3), c = bwFbm((p + vec2(0.0, e)) * 0.35 - w, 3);
        float amp = 0.25 + length(uWind) * 0.08;
        vec3 nW = normalize(vec3((a - b) * amp * 4.0, 1.0, (a - c) * amp * 4.0));
        normal = normalize((viewMatrix * vec4(nW, 0.0)).xyz);
      }`,
    fragmentColor: 'diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.8, 0.85, 0.9), uSnow * 0.0);',
  }, 'water');
  for (const a of doc.areas) {
    if (a.k !== 'water' || a.y === undefined) continue;
    const shape = new THREE.Shape();
    for (let i = 0; i < a.r.length; i += 2) {
      if (i === 0) shape.moveTo(a.r[i], a.r[i + 1]); else shape.lineTo(a.r[i], a.r[i + 1]);
    }
    for (const h of a.h ?? []) {
      const p = new THREE.Path();
      for (let i = 0; i < h.length; i += 2) { if (i === 0) p.moveTo(h[i], h[i + 1]); else p.lineTo(h[i], h[i + 1]); }
      shape.holes.push(p);
    }
    const g = new THREE.ShapeGeometry(shape);
    // shape is in (x, z); lay it flat
    const pos = g.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i++) { const x = pos.getX(i), z = pos.getY(i); pos.setXYZ(i, x, a.y + 0.25, z); }
    g.computeVertexNormals();
    // ShapeGeometry winds counter-clockwise in (x, y): after the swap the face points down; flip it
    const ix = g.index!;
    for (let i = 0; i < ix.count; i += 3) { const t = ix.getX(i + 1); ix.setX(i + 1, ix.getX(i + 2)); ix.setX(i + 2, t); }
    g.computeVertexNormals();
    const m = new THREE.Mesh(g, mat);
    m.receiveShadow = true;
    group.add(m);
  }
  return group;
}
