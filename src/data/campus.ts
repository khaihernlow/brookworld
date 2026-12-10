/** The baked campus (tools/bake/bake.py): types, loading, and terrain sampling. */

export interface Building {
  id: number;
  k: string;          // OSM building kind
  n?: string;         // name
  g: number;          // base elevation (m), just below the lowest ground around it
  y: number;          // roof elevation (m); the ridge for pitched roofs
  eave?: number;      // eave elevation for pitched roofs
  roof?: string;      // 'gabled' | 'hipped' | ...
  r: number[][];      // outer rings, flat [x, z, x, z, ...]
  h?: number[][][];   // holes per ring
  parts?: { r: number[]; y: number }[];
  est?: 1;            // height estimated (no LiDAR match)
  levels?: string;
  colour?: string;
  material?: string;
  roofColour?: string;
  rc?: string;        // roof colour measured from aerial imagery
  amenity?: string;
}

export interface Area { k: string; r: number[]; h?: number[][]; y?: number; n?: string }
export interface Line { k: string; c: string; w: number; p: number[]; s?: string; bridge?: 1; tunnel?: 1; layer?: string; n?: string; crossing?: 1; oneway?: 1 }

export interface TerrainMeta { nx: number; nz: number; res: number; x0: number; z0: number; base: number; scale: number; enc?: string }

export interface CampusDoc {
  v: number;
  lidarSurvey?: string;
  extent: [number, number, number, number];
  terrain: TerrainMeta;
  trees: { count: number; stride: number };
  buildings: Building[];
  areas: Area[];
  lines: Line[];
  lamps: [number, number][];
  mappedTrees: [number, number][];
  sources: string[];
}

export class Heightfield {
  readonly h: Float32Array;
  /** `raw` is the decompressed byte planes of terrain.bwz (see tools/bake/bake.py). */
  constructor(readonly m: TerrainMeta, raw: ArrayBuffer) {
    const n = m.nx * m.nz;
    const b = new Uint8Array(raw);
    this.h = new Float32Array(n);
    let prevRowStart = 0;
    for (let r = 0; r < m.nz; r++) {
      let v = 0;
      for (let c = 0; c < m.nx; c++) {
        const i = r * m.nx + c;
        const d = ((b[n + i] << 8) | b[i]) << 16 >> 16; // int16 from two planes
        v = c === 0 ? (r === 0 ? d : prevRowStart + d) : v + d;
        if (c === 0) prevRowStart = v;
        this.h[i] = m.base + v * m.scale;
      }
    }
  }
  /** Ground elevation at (x, z), bilinear. */
  at(x: number, z: number): number {
    const { nx, nz, res, x0, z0 } = this.m;
    let fx = (x - x0) / res - 0.5, fz = (z - z0) / res - 0.5;
    fx = Math.min(Math.max(fx, 0), nx - 1.001);
    fz = Math.min(Math.max(fz, 0), nz - 1.001);
    const c = Math.floor(fx), r = Math.floor(fz), tx = fx - c, tz = fz - r;
    const i = r * nx + c, h = this.h;
    return (h[i] * (1 - tx) + h[i + 1] * tx) * (1 - tz) + (h[i + nx] * (1 - tx) + h[i + nx + 1] * tx) * tz;
  }
}

export interface Trees { x: Float32Array; z: Float32Array; h: Float32Array; r: Float32Array; dens: Float32Array; count: number }

export async function loadCampus(onProgress?: (f: number) => void) {
  const parts = [0, 0, 0];
  const report = () => onProgress?.((parts[0] + parts[1] + parts[2]) / 3);
  const fetchBuf = async (url: string, i: number) => {
    const res = await fetch(url);
    if (!res.ok || !res.body) throw new Error(`${url}: ${res.status}`);
    const total = +(res.headers.get('content-length') ?? 0);
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      parts[i] = total ? Math.min(1, got / total) : 0.5;
      report();
    }
    parts[i] = 1;
    report();
    const out = new Uint8Array(got);
    let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.length; }
    return out.buffer;
  };
  const [docBuf, terrGz, treeBuf] = await Promise.all([
    fetchBuf('data/campus.json', 0),
    fetchBuf('data/terrain.bwz', 1),
    fetchBuf('data/trees.bin', 2),
  ]);
  const terrBuf = await new Response(new Blob([terrGz]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  const doc = JSON.parse(new TextDecoder().decode(docBuf)) as CampusDoc;
  const ground = new Heightfield(doc.terrain, terrBuf);
  const dv = new DataView(treeBuf);
  const n = Math.floor(treeBuf.byteLength / 7);
  const trees: Trees = { x: new Float32Array(n), z: new Float32Array(n), h: new Float32Array(n), r: new Float32Array(n), dens: new Float32Array(n), count: n };
  for (let i = 0; i < n; i++) {
    const o = i * 7;
    trees.x[i] = dv.getInt16(o, true) / 10;
    trees.z[i] = dv.getInt16(o + 2, true) / 10;
    trees.h[i] = dv.getUint8(o + 4) / 4;
    trees.r[i] = dv.getUint8(o + 5) / 10;
    trees.dens[i] = dv.getUint8(o + 6) / 255;
  }
  // street furniture and doors (tools/bake/furniture.py); optional
  let furniture: { k: string; x: number; z: number; [tag: string]: unknown }[] = [];
  try { const r = await fetch('data/furniture.json'); if (r.ok) furniture = await r.json(); } catch { /* without it, no doors or furniture */ }
  return { doc, ground, trees, furniture };
}
