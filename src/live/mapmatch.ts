/**
 * Map matching: snaps a hand-drawn route onto the road network, so a bus drives on the road rather than across the
 * field beside it. A hidden Markov model over road positions (after Newson and Krumm, 2009): each sample of the drawn
 * route may lie on any road within reach (closer is likelier), and consecutive samples are likelier where the
 * distance along the roads between them matches the distance along the drawing. Viterbi picks the best sequence;
 * the matched shape is then traced through the road network between them.
 */
export type Pt = [number, number];

interface Seg { a: number; b: number; len: number }
interface Cand { seg: number; t: number; x: number; z: number; d: number }

export class RoadGraph {
  nodes: Pt[] = [];
  segs: Seg[] = [];
  adj: { to: number; len: number; seg: number }[][] = [];
  private key = new Map<string, number>();
  private grid = new Map<string, number[]>();
  private readonly cell = 40;

  constructor(lines: number[][]) {
    for (const p of lines) {
      let prev = -1;
      for (let i = 0; i + 1 < p.length; i += 2) {
        const n = this.node(p[i], p[i + 1]);
        if (prev >= 0 && prev !== n) this.addSeg(prev, n);
        prev = n;
      }
    }
  }

  private node(x: number, z: number) {
    // OpenStreetMap ways share nodes at junctions: the same coordinates join them
    const k = `${Math.round(x * 10)},${Math.round(z * 10)}`;
    let i = this.key.get(k);
    if (i === undefined) { i = this.nodes.length; this.nodes.push([x, z]); this.adj.push([]); this.key.set(k, i); }
    return i;
  }

  private addSeg(a: number, b: number) {
    const [ax, az] = this.nodes[a], [bx, bz] = this.nodes[b];
    const len = Math.hypot(bx - ax, bz - az);
    const s = this.segs.length;
    this.segs.push({ a, b, len });
    this.adj[a].push({ to: b, len, seg: s });
    this.adj[b].push({ to: a, len, seg: s });
    const c = this.cell;
    const x0 = Math.floor(Math.min(ax, bx) / c), x1 = Math.floor(Math.max(ax, bx) / c);
    const z0 = Math.floor(Math.min(az, bz) / c), z1 = Math.floor(Math.max(az, bz) / c);
    for (let gx = x0; gx <= x1; gx++) for (let gz = z0; gz <= z1; gz++) {
      const k = `${gx},${gz}`;
      let l = this.grid.get(k);
      if (!l) this.grid.set(k, (l = []));
      l.push(s);
    }
  }

  candidates(x: number, z: number, radius: number, max: number): Cand[] {
    const c = this.cell, out: Cand[] = [];
    const seen = new Set<number>();
    for (let gx = Math.floor((x - radius) / c); gx <= Math.floor((x + radius) / c); gx++) {
      for (let gz = Math.floor((z - radius) / c); gz <= Math.floor((z + radius) / c); gz++) {
        for (const s of this.grid.get(`${gx},${gz}`) ?? []) {
          if (seen.has(s)) continue;
          seen.add(s);
          const { a, b, len } = this.segs[s];
          const [ax, az] = this.nodes[a], [bx, bz] = this.nodes[b];
          const t = len < 1e-6 ? 0 : Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (z - az) * (bz - az)) / (len * len)));
          const px = ax + (bx - ax) * t, pz = az + (bz - az) * t;
          const d = Math.hypot(x - px, z - pz);
          if (d <= radius) out.push({ seg: s, t, x: px, z: pz, d });
        }
      }
    }
    out.sort((p, q) => p.d - q.d);
    return out.slice(0, max);
  }

  private cache = new Map<number, { dist: Map<number, number>; prev: Map<number, number> }>();
  /** Shortest distances from a node, out to a limit. */
  dijkstra(src: number, limit: number) {
    const hit = this.cache.get(src);
    if (hit) return hit;
    const dist = new Map<number, number>([[src, 0]]), prev = new Map<number, number>();
    const open: [number, number][] = [[0, src]];
    while (open.length) {
      let bi = 0;
      for (let i = 1; i < open.length; i++) if (open[i][0] < open[bi][0]) bi = i;
      const [d, n] = open[bi];
      open[bi] = open[open.length - 1];
      open.pop();
      if (d > (dist.get(n) ?? Infinity) || d > limit) continue;
      for (const e of this.adj[n]) {
        const nd = d + e.len;
        if (nd < (dist.get(e.to) ?? Infinity) && nd <= limit) { dist.set(e.to, nd); prev.set(e.to, n); open.push([nd, e.to]); }
      }
    }
    const r = { dist, prev };
    this.cache.set(src, r);
    return r;
  }

  /** Distance along roads from one road position to another, with the nodes passed through. */
  route(p: Cand, q: Cand, limit: number): { d: number; via: number[] } | null {
    if (p.seg === q.seg) return { d: Math.abs(q.t - p.t) * this.segs[p.seg].len, via: [] };
    const sp = this.segs[p.seg], sq = this.segs[q.seg];
    let best: { d: number; from: number; to: number } | null = null;
    for (const [from, df] of [[sp.a, p.t * sp.len], [sp.b, (1 - p.t) * sp.len]] as const) {
      const { dist } = this.dijkstra(from, limit);
      for (const [to, dt] of [[sq.a, q.t * sq.len], [sq.b, (1 - q.t) * sq.len]] as const) {
        const m = dist.get(to);
        if (m === undefined) continue;
        const d = df + m + dt;
        if (!best || d < best.d) best = { d, from, to };
      }
    }
    if (!best) return null;
    const { prev } = this.dijkstra(best.from, limit);
    const via: number[] = [];
    for (let n: number | undefined = best.to; n !== undefined && n !== best.from; n = prev.get(n)) via.push(n);
    via.push(best.from);
    via.reverse();
    return { d: best.d, via };
  }
}

/** Resamples a polyline every `step` metres. */
function resample(pts: Pt[], step: number): Pt[] {
  const out: Pt[] = [pts[0]];
  let carry = 0;
  for (let i = 1; i < pts.length; i++) {
    const [ax, az] = pts[i - 1], [bx, bz] = pts[i];
    const len = Math.hypot(bx - ax, bz - az);
    let t = step - carry;
    while (t <= len) { out.push([ax + ((bx - ax) * t) / len, az + ((bz - az) * t) / len]); t += step; }
    carry = len - (t - step);
  }
  out.push(pts[pts.length - 1]);
  return out;
}

/**
 * The drawn route, matched to the roads. Stretches with no road in reach (a car park the map lacks, a stretch off
 * campus) keep the drawn line.
 */
export function matchRoute(g: RoadGraph, drawn: Pt[], opts = { step: 12, radius: 30, wide: 130, sigma: 7, beta: 6 }): Pt[] {
  if (drawn.length < 2) return drawn;
  const samples = resample(drawn, opts.step);
  const out: Pt[] = [];
  let i = 0;
  while (i < samples.length) {
    // a run of samples that all have roads in reach
    const run: { p: Pt; c: Cand[] }[] = [];
    while (i < samples.length) {
      // ETA Spot sometimes draws a straight shortcut across fields where the bus follows curving roads: search
      // wider there, and let the road network supply the real path between the matched points
      let c = g.candidates(samples[i][0], samples[i][1], opts.radius, 5);
      if (!c.length) c = g.candidates(samples[i][0], samples[i][1], opts.wide, 5);
      if (!c.length) break;
      run.push({ p: samples[i], c });
      i++;
    }
    if (run.length) out.push(...viterbi(g, run, opts));
    if (i < samples.length) { out.push(samples[i]); i++; } // no road here: keep the drawing
  }
  // drop repeats
  return out.filter((p, k) => k === 0 || Math.hypot(p[0] - out[k - 1][0], p[1] - out[k - 1][1]) > 0.3);
}

function viterbi(g: RoadGraph, run: { p: Pt; c: Cand[] }[], o: { step: number; sigma: number; beta: number }): Pt[] {
  const emit = (c: Cand) => -(c.d * c.d) / (2 * o.sigma * o.sigma);
  let score = run[0].c.map(emit);
  const back: number[][] = [run[0].c.map(() => -1)];
  const paths: ({ via: number[] } | null)[][][] = [[]];
  for (let k = 1; k < run.length; k++) {
    const prev = run[k - 1], cur = run[k];
    const straight = Math.hypot(cur.p[0] - prev.p[0], cur.p[1] - prev.p[1]);
    const ns: number[] = [], nb: number[] = [], np: ({ via: number[] } | null)[][] = [];
    for (let j = 0; j < cur.c.length; j++) {
      let best = -Infinity, arg = -1;
      const row: ({ via: number[] } | null)[] = [];
      for (let q = 0; q < prev.c.length; q++) {
        const r = g.route(prev.c[q], cur.c[j], Math.max(400, straight * 4));
        row.push(r);
        if (!r || !Number.isFinite(score[q])) continue;
        const s = score[q] - Math.abs(r.d - straight) / o.beta + emit(cur.c[j]);
        if (s > best) { best = s; arg = q; }
      }
      // if no road path links it to anything before, start afresh here rather than lose the run
      if (arg < 0) { best = Math.max(...score) - 50 + emit(cur.c[j]); arg = score.indexOf(Math.max(...score)); }
      ns.push(best); nb.push(arg); np.push(row);
    }
    score = ns; back.push(nb); paths.push(np);
  }
  // trace back the best sequence
  let j = score.indexOf(Math.max(...score));
  const chosen: number[] = new Array(run.length);
  for (let k = run.length - 1; k >= 0; k--) { chosen[k] = j; j = back[k][j]; }
  const pts: Pt[] = [];
  for (let k = 0; k < run.length; k++) {
    const c = run[k].c[chosen[k]];
    if (k > 0) {
      const r = paths[k][chosen[k]]?.[chosen[k - 1]];
      if (r) for (const n of r.via) pts.push(g.nodes[n]);
    }
    pts.push([c.x, c.z]);
  }
  return pts;
}
