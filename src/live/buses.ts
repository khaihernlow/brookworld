import * as THREE from 'three';
import { toLocal } from '../geo.ts';
import type { Surface } from '../engine/ground.ts';
import type { LiveLayer } from '../engine/engine.ts';
import { FULL, SHUTTLE, busGeometry, busMaterial } from '../engine/busModel.ts';
import { patchMaterial } from '../engine/shared.ts';
import { RoadGraph, matchRoute, type Pt } from './mapmatch.ts';

const BLOB_GEO = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
let blobMat: THREE.MeshBasicMaterial | null = null;
/** A rounded, soft-edged dark patch: the shadow a vehicle casts on the road under an overcast or high sky. */
function blobMaterial() {
  if (blobMat) return blobMat;
  const c = document.createElement('canvas');
  c.width = 64; c.height = 128;
  const ctx = c.getContext('2d')!;
  // the alpha map reads the green channel: white where the shadow is
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 64, 128);
  ctx.filter = 'blur(9px)';
  ctx.fillStyle = '#fff';
  ctx.beginPath(); ctx.roundRect(14, 14, 36, 100, 10); ctx.fill();
  const tex = new THREE.CanvasTexture(c);
  blobMat = new THREE.MeshBasicMaterial({ color: 0x000000, alphaMap: tex, transparent: true, opacity: 0.6, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
  return blobMat;
}

/**
 * Stony Brook's campus buses, live from ETA Spot (stonybrook.etaspot.net).
 *
 * - Routes: ETA Spot's hand-drawn shapes, snapped onto the mapped roads (mapmatch.ts).
 * - Motion: each bus reports about every 10 s. The bus shown glides from where it is to the latest report along its
 *   route, braking into a report where it has stopped and pulling away from one where it was standing, so it lags
 *   the real bus by about one report. Nothing is extrapolated past the last report: a bus never overshoots a stop.
 * - It keeps to the right-hand lane, and pulls in to the kerb at a stop.
 */
const API = 'https://stonybrook.etaspot.net/service.php';
const TOKEN = 'TESTING';
const POLL_MS = 5000;
const STALE_MS = 10 * 60_000; // buses not heard from in 10 minutes are parked or off: not shown
const LANE = 1.7;             // metres right of the road's centre line
const KERB = 3.4;             // at a stop
const STOP_REACH = 35;        // a standing bus this close (along its route) to one of its stops is at that stop

interface Route { id: number; name: string; abbr: string; color: THREE.Color; css: string; pts: Pt[]; cum: number[]; length: number; closed: boolean; stopIds: number[]; stopS: Map<number, number> }
interface Stop { id: number; name: string; x: number; z: number; routes: number[] }
interface Eta { stopID: number; minutes: number; time: string; status: string }
export interface BusInfo { id: string; route: Route | null; load: number; capacity: number; inService: boolean; receiveTime: number; etas: Eta[]; onSchedule: number; direction: string; atStop: number | null }

interface Bus {
  info: BusInfo;
  mesh: THREE.Mesh;
  label: HTMLElement;
  // the leg being shown: from where the bus was shown to the latest report, by distance along the route when on it
  fromS: number | null; toS: number | null;
  fromXZ: THREE.Vector2; toXZ: THREE.Vector2;
  t: number; dur: number;
  easeIn: boolean; easeOut: boolean; // pulling away from a standstill; braking into one
  heading: number;                   // radians from north, as reported
  dir: number;                       // +1 travelling with the route's drawing, -1 against it
  lastS: number | null;
  lastFix: THREE.Vector2 | null;
  standing: boolean;
  side: number;                      // current sideways offset (eased between lane and kerb)
}

/** Google encoded polyline, as ETA Spot uses for route shapes. */
function decodePolyline(s: string): [number, number][] {
  const out: [number, number][] = [];
  let i = 0, lat = 0, lng = 0;
  while (i < s.length) {
    for (const which of [0, 1]) {
      let shift = 0, result = 0, b: number;
      do { b = s.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20 && i < s.length);
      const d = result & 1 ? ~(result >> 1) : result >> 1;
      if (which === 0) lat += d; else lng += d;
    }
    out.push([lat / 1e5, lng / 1e5]);
  }
  return out;
}

function withLengths(r: Omit<Route, 'cum' | 'length' | 'closed'>): Route {
  const pts = r.pts;
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const length = cum[cum.length - 1] ?? 0;
  const closed = pts.length > 2 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) < 40;
  return { ...r, cum, length, closed };
}

/** Point and direction at distance s along a route. */
function along(r: Route, s: number): { x: number; z: number; dx: number; dz: number } {
  if (r.closed) s = ((s % r.length) + r.length) % r.length;
  s = Math.max(0, Math.min(r.length, s));
  let lo = 0, hi = r.cum.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (r.cum[m] <= s) lo = m; else hi = m; }
  const a = r.pts[lo], b = r.pts[hi];
  const seg = r.cum[hi] - r.cum[lo] || 1;
  const f = (s - r.cum[lo]) / seg;
  return { x: a[0] + (b[0] - a[0]) * f, z: a[1] + (b[1] - a[1]) * f, dx: (b[0] - a[0]) / seg, dz: (b[1] - a[1]) / seg };
}

/**
 * Where on its route a report falls. Routes often run out and back over the same road, so the nearest point is not
 * enough: prefer a point whose direction agrees with the bus's heading, and one just ahead of where it was.
 */
function project(r: Route, x: number, z: number, headingRad: number | null, prevS: number | null): { s: number; d: number; dir: number } | null {
  const hx = headingRad === null ? 0 : Math.sin(headingRad), hz = headingRad === null ? 0 : -Math.cos(headingRad);
  let best: { s: number; d: number; dir: number; score: number } | null = null;
  for (let i = 0; i + 1 < r.pts.length; i++) {
    const [ax, az] = r.pts[i], [bx, bz] = r.pts[i + 1];
    const vx = bx - ax, vz = bz - az, l2 = vx * vx + vz * vz;
    if (l2 < 1e-6) continue;
    const t = Math.max(0, Math.min(1, ((x - ax) * vx + (z - az) * vz) / l2));
    const px = ax + vx * t, pz = az + vz * t;
    const d = Math.hypot(x - px, z - pz);
    if (d > 45) continue;
    const l = Math.sqrt(l2);
    const align = headingRad === null ? 1 : (vx * hx + vz * hz) / l; // 1 same way, -1 opposite
    const s = r.cum[i] + t * l;
    let jump = 0;
    if (prevS !== null) {
      let ds = s - prevS;
      if (r.closed) ds = ((ds % r.length) + r.length) % r.length;
      jump = ds < -3 ? 400 : Math.max(0, ds - 300); // going backwards or leaping far is unlikely in one report
    }
    // ETA Spot drives most routes with the drawing; out-and-back routes are drawn both ways, so heading decides
    const score = d + (1 - align) * 25 + jump * 0.2;
    if (!best || score < best.score) best = { s, d, dir: 1, score };
  }
  return best ? { s: best.s, d: best.d, dir: best.dir } : null;
}

const ease = (t: number, inn: boolean, out: boolean) => {
  t = Math.min(1, Math.max(0, t));
  if (inn && out) return t * t * (3 - 2 * t);
  if (inn) return t * t;
  if (out) return 1 - (1 - t) * (1 - t);
  return t;
};

export class BusLayer implements LiveLayer {
  readonly group = new THREE.Group();
  routes = new Map<number, Route>();
  stops = new Map<number, Stop>();
  private buses = new Map<string, Bus>();
  private material = busMaterial();
  private geoCache = new Map<string, THREE.BufferGeometry>();
  private labelRoot: HTMLElement;
  private routeLines = new THREE.Group();
  private stopMesh: THREE.InstancedMesh | null = null;
  private stopList: Stop[] = [];
  private timer = 0;
  private live = true;
  private graph: RoadGraph;
  lastUpdate = 0;
  error: string | null = null;
  onSelect?: (b: BusInfo, x: number, y: number) => void;

  constructor(private surface: Surface, private extent: number[], uiRoot: HTMLElement, roads: number[][]) {
    this.group.name = 'buses';
    this.group.add(this.routeLines);
    this.labelRoot = document.createElement('div');
    this.labelRoot.className = 'bus-labels';
    uiRoot.prepend(this.labelRoot);
    this.graph = new RoadGraph(roads);
  }

  async start() {
    try {
      const [routes, stops] = await Promise.all([
        fetch(`${API}?service=get_routes&token=${TOKEN}`).then((r) => r.json()),
        fetch(`${API}?service=get_stops&token=${TOKEN}`).then((r) => r.json()),
      ]);
      const t0 = performance.now();
      for (const r of routes.get_routes ?? []) {
        const drawn = decodePolyline(r.encLine ?? '').map(([la, lo]) => toLocal(la, lo)) as Pt[];
        const clean: Pt[] = [];
        for (const p of drawn) { const q = clean[clean.length - 1]; if (!q || Math.hypot(p[0] - q[0], p[1] - q[1]) > 0.5) clean.push(p); }
        const pts = clean.length > 1 ? matchRoute(this.graph, clean) : clean;
        const css = /^#[0-9a-f]{6}$/i.test(r.color) && r.color !== '#020202' ? r.color : '#8a8f98';
        this.routes.set(r.id, withLengths({ id: r.id, name: r.name, abbr: r.abbr, color: new THREE.Color(css), css, pts, stopIds: r.stops ?? [], stopS: new Map() }));
      }
      console.info(`buses: ${this.routes.size} routes matched to the roads in ${Math.round(performance.now() - t0)} ms`);
      for (const s of stops.get_stops ?? stops ?? []) {
        const [x, z] = toLocal(s.lat, s.lng);
        const st: Stop = this.stops.get(s.id) ?? { id: s.id, name: s.name, x, z, routes: [] as number[] };
        if (s.rid !== undefined && !st.routes.includes(s.rid)) st.routes.push(s.rid);
        this.stops.set(s.id, st);
      }
      // where each stop falls along each route that serves it
      for (const r of this.routes.values()) {
        for (const id of r.stopIds) {
          const st = this.stops.get(id);
          if (!st) continue;
          const p = project(r, st.x, st.z, null, null);
          if (p && p.d < 40) r.stopS.set(id, p.s);
        }
      }
      this.drawRoutes();
      this.drawStops();
    } catch (e) {
      this.error = `routes: ${e}`;
    }
    await this.poll();
    this.timer = window.setInterval(() => { if (!document.hidden && this.live) this.poll(); }, POLL_MS);
  }

  /** Buses are only shown live; the time bar elsewhere hides them. */
  setLive(live: boolean) {
    if (live === this.live) return;
    this.live = live;
    this.group.visible = live;
    this.labelRoot.style.display = live ? '' : 'none';
    if (live) this.poll();
  }

  private async poll() {
    try {
      const r = await fetch(`${API}?service=get_vehicles&includeETAData=1&orderedETAArray=1&token=${TOKEN}`);
      const j = await r.json();
      this.ingest(j.get_vehicles ?? []);
      this.lastUpdate = Date.now();
      this.error = null;
    } catch (e) {
      this.error = String(e);
    }
  }

  private geometryFor(route: Route | null, shuttle: boolean) {
    const key = `${route?.id ?? 'none'}-${shuttle}`;
    let g = this.geoCache.get(key);
    if (!g) { g = busGeometry(shuttle ? SHUTTLE : FULL, route?.color ?? new THREE.Color('#8a8f98')); this.geoCache.set(key, g); }
    return g;
  }

  /** The stop of its route a standing bus is at, if any: its distance along the route. */
  private stopNear(r: Route, s: number): { id: number; s: number } | null {
    let best: { id: number; s: number; d: number } | null = null;
    for (const [id, ss] of r.stopS) {
      let d = Math.abs(ss - s);
      if (r.closed) d = Math.min(d, r.length - d);
      if (d < STOP_REACH && (!best || d < best.d)) best = { id, s: ss, d };
    }
    return best;
  }

  private ingest(list: Record<string, unknown>[]) {
    const now = Date.now();
    const seen = new Set<string>();
    const [x0, x1, z0, z1] = this.extent;
    for (const v of list) {
      const id = String(v.equipmentID ?? '').trim();
      const rx = Number(v.receiveTime ?? 0);
      if (!id || now - rx > STALE_MS) continue;
      const [x, z] = toLocal(Number(v.lat), Number(v.lng));
      if (x < x0 - 200 || x > x1 + 200 || z < z0 - 200 || z > z1 + 200) continue; // far from campus (Southampton runs)
      seen.add(id);
      const route = this.routes.get(Number(v.routeID)) ?? null;
      const inService = Number(v.inService) === 1 && !!route;
      const capacity = Number(v.capacity ?? 0);
      const info: BusInfo = {
        id, route: inService ? route : null, load: Number(v.load ?? 0), capacity, inService, receiveTime: rx,
        etas: ((v.minutesToNextStops as Eta[] | undefined) ?? []).slice(0, 4), onSchedule: Number(v.onSchedule ?? 0),
        direction: String(v.direction ?? ''), atStop: null,
      };
      const heading = (Number(v.h ?? 0) * Math.PI) / 180;
      const shuttle = capacity > 0 && capacity <= 25;
      let b = this.buses.get(id);
      if (!b) {
        const mesh = new THREE.Mesh(this.geometryFor(info.route, shuttle), this.material);
        // a soft shadow on the road under it, so the sun's shadow map need not be re-rendered as buses move
        mesh.castShadow = false;
        mesh.receiveShadow = true;
        const sz = shuttle ? SHUTTLE : FULL;
        const blob = new THREE.Mesh(BLOB_GEO, blobMaterial());
        blob.scale.set(sz.width + 1.0, 1, sz.length + 1.4);
        blob.position.y = 0.05;
        blob.renderOrder = -1;
        mesh.add(blob);
        mesh.userData.busId = id;
        this.group.add(mesh);
        const label = document.createElement('button');
        label.className = 'bus-label';
        label.onclick = (e) => { const bb = this.buses.get(id); if (bb) this.onSelect?.(bb.info, e.clientX, e.clientY); };
        this.labelRoot.appendChild(label);
        b = { info, mesh, label, fromS: null, toS: null, fromXZ: new THREE.Vector2(x, z), toXZ: new THREE.Vector2(x, z), t: 1, dur: 1, easeIn: false, easeOut: false, heading, dir: 1, lastS: null, lastFix: null, standing: false, side: LANE };
        this.buses.set(id, b);
      }
      if (b.info.receiveTime === rx && b.lastFix) { b.info = { ...info, atStop: b.info.atStop }; continue; } // nothing new
      if (b.info.route?.id !== info.route?.id) b.mesh.geometry = this.geometryFor(info.route, shuttle);

      // start this leg from wherever the bus is shown now
      const cur = this.shown(b);
      const sameRoute = !!(b.info.route && info.route && b.info.route.id === info.route.id);
      b.fromXZ.set(cur.x, cur.z);
      b.fromS = sameRoute && b.toS !== null ? cur.s : null;
      const moved = b.lastFix ? Math.hypot(x - b.lastFix.x, z - b.lastFix.y) : Infinity;
      const standing = moved < 4;
      let p = info.route ? project(info.route, x, z, standing ? null : heading, b.lastS) : null;
      // a standing bus near one of its stops is at that stop: put it there, at the kerb
      if (p && info.route && standing) {
        const st = this.stopNear(info.route, p.s);
        if (st) { p = { ...p, s: st.s }; info.atStop = st.id; }
      }
      b.toS = p ? p.s : null;
      if (b.toS !== null && b.fromS !== null && info.route) {
        // keep the motion forward on loops; give up on following the route for implausible jumps
        let ds = b.toS - b.fromS;
        if (info.route.closed) { ds = ((ds % info.route.length) + info.route.length) % info.route.length; if (ds > info.route.length / 2) ds -= info.route.length; }
        if (Math.abs(ds) > 600) b.fromS = null; else b.toS = b.fromS + ds;
        if (Math.abs(ds) > 0.5) b.dir = ds > 0 ? 1 : -1;
      }
      b.lastS = p ? p.s : null;
      b.toXZ.set(x, z);
      b.easeIn = b.standing && !standing;   // pulling away
      b.easeOut = standing && !b.standing;  // braking in
      b.standing = standing;
      b.lastFix = new THREE.Vector2(x, z);
      b.dur = Math.min(15, Math.max(3, (rx - b.info.receiveTime) / 1000 || 10));
      b.t = 0;
      b.heading = heading;
      b.info = info;
    }
    for (const [id, b] of this.buses) {
      if (!seen.has(id)) { this.group.remove(b.mesh); b.label.remove(); this.buses.delete(id); }
    }
  }

  /** Where the bus is shown now: position, direction of travel, and distance along its route. */
  private shown(b: Bus): { x: number; z: number; dx: number; dz: number; s: number } {
    const f = ease(b.t, b.easeIn, b.easeOut);
    const r = b.info.route;
    if (r && b.toS !== null) {
      const s = b.fromS !== null ? b.fromS + (b.toS - b.fromS) * f : b.toS;
      const a = along(r, s);
      const dx = a.dx * b.dir, dz = a.dz * b.dir;
      if (b.fromS === null && b.t < 1) {
        // joining the route from off it (a detour, or the first report): blend in
        return { x: b.fromXZ.x + (a.x - b.fromXZ.x) * f, z: b.fromXZ.y + (a.z - b.fromXZ.y) * f, dx, dz, s };
      }
      return { x: a.x, z: a.z, dx, dz, s };
    }
    return { x: b.fromXZ.x + (b.toXZ.x - b.fromXZ.x) * f, z: b.fromXZ.y + (b.toXZ.y - b.fromXZ.y) * f, dx: Math.sin(b.heading), dz: -Math.cos(b.heading), s: 0 };
  }

  private drawRoutes() {
    const [x0, x1, z0, z1] = this.extent;
    for (const r of this.routes.values()) {
      if (r.pts.length < 2) continue;
      const pos: number[] = [], idx: number[] = [];
      const w = 0.9;
      let run = -1;
      for (let i = 0; i < r.pts.length; i++) {
        const [x, z] = r.pts[i];
        const inside = x > x0 && x < x1 && z > z0 && z < z1;
        if (!inside) { run = -1; continue; }
        const a = r.pts[Math.max(0, i - 1)], c = r.pts[Math.min(r.pts.length - 1, i + 1)];
        let dx = c[0] - a[0], dz = c[1] - a[1];
        const l = Math.hypot(dx, dz) || 1; dx /= l; dz /= l;
        const base = pos.length / 3;
        for (const sgn of [-1, 1]) {
          const px = x - dz * w * 0.5 * sgn, pz = z + dx * w * 0.5 * sgn;
          pos.push(px, this.surface.at(px, pz) + 0.12, pz);
        }
        if (run >= 0) idx.push(run, base, run + 1, run + 1, base, base + 1);
        run = base;
      }
      if (!idx.length) continue;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setIndex(idx);
      g.computeVertexNormals();
      const m = new THREE.MeshStandardMaterial({ color: r.color, transparent: true, opacity: 0.38, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -6, side: THREE.DoubleSide });
      patchMaterial(m, { emissive: 'totalEmissiveRadiance += diffuseColor.rgb * (0.08 + uLamps * 0.25);' }, 'route-line');
      const mesh = new THREE.Mesh(g, m);
      mesh.renderOrder = 2;
      mesh.userData.routeId = r.id;
      this.routeLines.add(mesh);
    }
  }

  /** Bus stop signs: a post with a white plate and a red band, at each stop's mapped spot. */
  private drawStops() {
    const [x0, x1, z0, z1] = this.extent;
    this.stopList = [...this.stops.values()].filter((s) => s.x > x0 && s.x < x1 && s.z > z0 && s.z < z1);
    const post = new THREE.CylinderGeometry(0.04, 0.04, 2.6, 6).translate(0, 1.3, 0);
    const plate = new THREE.BoxGeometry(0.46, 0.6, 0.03).translate(0, 2.35, 0);
    const band = new THREE.BoxGeometry(0.47, 0.14, 0.035).translate(0, 2.6, 0);
    const tint = (g: THREE.BufferGeometry, c: string) => {
      const col = new THREE.Color(c), n = g.attributes.position.count, a = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) a.set([col.r, col.g, col.b], i * 3);
      g.setAttribute('color', new THREE.BufferAttribute(a, 3));
      g.deleteAttribute('uv');
      return g.index ? g.toNonIndexed() : g;
    };
    const parts = [tint(post, '#4a4d50'), tint(plate, '#f2f2ee'), tint(band, '#990000')];
    const merged = new THREE.BufferGeometry();
    for (const name of ['position', 'normal', 'color']) {
      const arrs = parts.map((g) => g.getAttribute(name).array as Float32Array);
      const total = arrs.reduce((s, a) => s + a.length, 0), m = new Float32Array(total);
      let o = 0;
      for (const a of arrs) { m.set(a, o); o += a.length; }
      merged.setAttribute(name, new THREE.BufferAttribute(m, 3));
    }
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6 });
    patchMaterial(mat, { emissive: 'totalEmissiveRadiance += diffuseColor.rgb * uLamps * 0.25;' }, 'bus-stop');
    const mesh = new THREE.InstancedMesh(merged, mat, this.stopList.length);
    this.stopList.forEach((s, i) => {
      const m = new THREE.Matrix4().makeTranslation(s.x, this.surface.at(s.x, s.z), s.z);
      mesh.setMatrixAt(i, m);
    });
    mesh.castShadow = true;
    mesh.computeBoundingSphere();
    this.stopMesh = mesh;
    this.group.add(mesh);
  }

  update(dt: number, camera: THREE.PerspectiveCamera, viewDist: number) {
    if (!this.live) return;
    // from afar the buses grow, so they stay visible; up close they are life size
    const scale = THREE.MathUtils.clamp(viewDist / 260, 1, 6);
    const w = innerWidth, h = innerHeight;
    const v = new THREE.Vector3();
    const placed: { x: number; y: number; w: number }[] = [];
    // nearer buses first, so their labels keep their places and farther ones step aside
    const order = [...this.buses.values()].sort((a, b) => a.mesh.position.distanceToSquared(camera.position) - b.mesh.position.distanceToSquared(camera.position));
    for (const b of order) {
      b.t += dt / b.dur;
      const p = this.shown(b);
      const len = Math.hypot(p.dx, p.dz) || 1;
      const fx = p.dx / len, fz = p.dz / len;
      // keep right: the lane, or the kerb at a stop (eased, so the bus pulls in and out)
      const wantSide = b.info.atStop !== null && b.standing ? KERB : LANE;
      b.side += (wantSide - b.side) * Math.min(1, dt * 1.2);
      const side = b.side * Math.min(scale, 1.6);
      const x = p.x - fz * side, z = p.z + fx * side;
      const L = (b.info.capacity > 0 && b.info.capacity <= 25 ? SHUTTLE : FULL).length * 0.4 * scale;
      const yF = this.surface.at(x + fx * L, z + fz * L), yB = this.surface.at(x - fx * L, z - fz * L);
      const y = (yF + yB) / 2;
      b.mesh.position.set(x, y + 0.02, z);
      b.mesh.rotation.set(-Math.atan2(yF - yB, 2 * L), Math.atan2(fx, fz), 0, 'YXZ');
      b.mesh.scale.setScalar(scale);
      // the label rides above the bus
      v.set(x, y + 4.2 * scale, z).project(camera);
      const on = v.z < 1 && v.x > -1.1 && v.x < 1.1 && v.y > -1.1 && v.y < 1.1;
      b.label.style.display = on ? '' : 'none';
      if (!on) continue;
      const sx = ((v.x + 1) / 2) * w;
      let sy = ((1 - v.y) / 2) * h;
      const lw = b.label.offsetWidth || 90;
      for (let k = 0; k < 6; k++) {
        const hit = placed.find((q) => Math.abs(q.x - sx) < (q.w + lw) / 2 + 4 && Math.abs(q.y - sy) < 24);
        if (!hit) break;
        sy = hit.y - 25;
      }
      placed.push({ x: sx, y: sy, w: lw });
      b.label.style.transform = `translate(${sx}px, ${sy}px) translate(-50%, -100%)`;
      const r = b.info.route;
      const text = r ? `${r.abbr || r.name} · ${b.info.id}` : `Not in service · ${b.info.id}`;
      if (b.label.dataset.text !== text) {
        b.label.dataset.text = text;
        b.label.replaceChildren();
        const dot = document.createElement('i');
        dot.style.background = r?.css ?? '#8a8f98';
        b.label.append(dot, text);
      }
      b.label.classList.toggle('dim', !b.info.inService);
    }
    // stop signs grow a little from afar, and go when far enough not to matter
    if (this.stopMesh) {
      this.stopMesh.visible = viewDist < 1800;
      const ss = THREE.MathUtils.clamp(viewDist / 180, 1, 4);
      if (this.stopMesh.userData.scale !== ss) {
        const m = new THREE.Matrix4();
        this.stopList.forEach((s, i) => { m.makeScale(ss, ss, ss).setPosition(s.x, this.surface.at(s.x, s.z), s.z); this.stopMesh!.setMatrixAt(i, m); });
        this.stopMesh.instanceMatrix.needsUpdate = true;
        this.stopMesh.userData.scale = ss;
      }
    }
  }

  /** The bus under a screen point, if any. */
  pick(ray: THREE.Raycaster): BusInfo | null {
    const hits = ray.intersectObjects([...this.buses.values()].map((b) => b.mesh), false);
    if (!hits.length) return null;
    return this.buses.get(hits[0].object.userData.busId)?.info ?? null;
  }

  /** The stop under a screen point, with what is coming to it. */
  pickStop(ray: THREE.Raycaster): { stop: Stop; arrivals: { route: Route; bus: string; minutes: number; time: string }[] } | null {
    if (!this.stopMesh || !this.stopMesh.visible) return null;
    const hit = ray.intersectObject(this.stopMesh, false)[0];
    if (!hit || hit.instanceId === undefined) return null;
    const stop = this.stopList[hit.instanceId];
    const arrivals: { route: Route; bus: string; minutes: number; time: string }[] = [];
    for (const b of this.buses.values()) {
      if (!b.info.route) continue;
      for (const e of b.info.etas) if (e.stopID === stop.id) arrivals.push({ route: b.info.route, bus: b.info.id, minutes: e.minutes, time: e.time });
    }
    arrivals.sort((a, b) => a.minutes - b.minutes);
    return { stop, arrivals };
  }

  stopName(id: number) { return this.stops.get(id)?.name ?? `Stop ${id}`; }
  get count() { return [...this.buses.values()].filter((b) => b.info.inService).length; }
  dispose() { clearInterval(this.timer); }
}
