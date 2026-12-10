import * as THREE from 'three';
import { toLocal } from '../geo.ts';
import type { Surface } from '../engine/ground.ts';
import type { LiveLayer } from '../engine/engine.ts';
import { FULL, SHUTTLE, busGeometry, busMaterial } from '../engine/busModel.ts';
import { patchMaterial } from '../engine/shared.ts';

/**
 * Stony Brook's campus buses, live from ETA Spot (stonybrook.etaspot.net): where each bus is, how full, and its
 * next stops. Buses ride their route's drawn shape between reports, so they follow the road rather than cutting
 * corners, and lag the real bus by about one reporting interval (5 s). Nothing is extrapolated past the last report.
 */
const API = 'https://stonybrook.etaspot.net/service.php';
const TOKEN = 'TESTING';
const POLL_MS = 5000;
const STALE_MS = 10 * 60_000; // buses not heard from in 10 minutes are parked or off: not shown

interface Route { id: number; name: string; abbr: string; color: THREE.Color; css: string; pts: [number, number][]; cum: number[]; length: number; closed: boolean }
interface Stop { id: number; name: string; x: number; z: number }
interface Eta { stopID: number; minutes: number; time: string; status: string }
export interface BusInfo { id: string; route: Route | null; load: number; capacity: number; inService: boolean; receiveTime: number; etas: Eta[]; onSchedule: number; direction: string }

interface Bus {
  info: BusInfo;
  mesh: THREE.Mesh;
  label: HTMLElement;
  // motion: from the shown position to the latest report, along the route when on it
  fromS: number | null; toS: number | null;
  fromXZ: THREE.Vector2; toXZ: THREE.Vector2;
  t: number; dur: number;
  heading: number; // radians, compass
  lastS: number | null;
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

function makeRoute(r: { id: number; name: string; abbr: string; color: string; encLine: string }): Route {
  const raw = decodePolyline(r.encLine ?? '').map(([la, lo]) => toLocal(la, lo));
  const pts: [number, number][] = [];
  for (const p of raw) { const q = pts[pts.length - 1]; if (!q || Math.hypot(p[0] - q[0], p[1] - q[1]) > 0.5) pts.push(p); }
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const length = cum[cum.length - 1] ?? 0;
  const closed = pts.length > 2 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) < 40;
  const css = /^#[0-9a-f]{6}$/i.test(r.color) && r.color !== '#020202' ? r.color : '#8a8f98';
  return { id: r.id, name: r.name, abbr: r.abbr, color: new THREE.Color(css), css, pts, cum, length, closed };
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
 * Where on its route a report falls. Routes often run out and back over the same road, so the nearest point is
 * not enough: prefer a point whose direction agrees with the bus's heading, and one just ahead of where it was.
 */
function project(r: Route, x: number, z: number, headingRad: number, prevS: number | null): { s: number; d: number } | null {
  const hx = Math.sin(headingRad), hz = -Math.cos(headingRad);
  let best: { s: number; d: number; score: number } | null = null;
  for (let i = 0; i + 1 < r.pts.length; i++) {
    const [ax, az] = r.pts[i], [bx, bz] = r.pts[i + 1];
    const vx = bx - ax, vz = bz - az, l2 = vx * vx + vz * vz;
    if (l2 < 1e-6) continue;
    const t = Math.max(0, Math.min(1, ((x - ax) * vx + (z - az) * vz) / l2));
    const px = ax + vx * t, pz = az + vz * t;
    const d = Math.hypot(x - px, z - pz);
    if (d > 45) continue;
    const l = Math.sqrt(l2);
    const align = (vx * hx + vz * hz) / l; // 1 same way, -1 opposite
    const s = r.cum[i] + t * l;
    let jump = 0;
    if (prevS !== null) {
      let ds = s - prevS;
      if (r.closed) ds = ((ds % r.length) + r.length) % r.length;
      jump = ds < 0 ? 400 : Math.max(0, ds - 300); // going backwards or leaping far is unlikely in 5 s
    }
    const score = d + (1 - align) * 25 + jump * 0.2;
    if (!best || score < best.score) best = { s, d, score };
  }
  return best ? { s: best.s, d: best.d } : null;
}

export class BusLayer implements LiveLayer {
  readonly group = new THREE.Group();
  routes = new Map<number, Route>();
  stops = new Map<number, Stop>();
  private buses = new Map<string, Bus>();
  private material = busMaterial();
  private geoCache = new Map<string, THREE.BufferGeometry>();
  private labelRoot: HTMLElement;
  private routeLines = new THREE.Group();
  private timer = 0;
  private live = true;
  lastUpdate = 0;
  error: string | null = null;
  onSelect?: (b: BusInfo, x: number, y: number) => void;

  constructor(private surface: Surface, private extent: number[], uiRoot: HTMLElement) {
    this.group.name = 'buses';
    this.group.add(this.routeLines);
    this.labelRoot = document.createElement('div');
    this.labelRoot.className = 'bus-labels';
    uiRoot.prepend(this.labelRoot);
  }

  async start() {
    try {
      const [routes, stops] = await Promise.all([
        fetch(`${API}?service=get_routes&token=${TOKEN}`).then((r) => r.json()),
        fetch(`${API}?service=get_stops&token=${TOKEN}`).then((r) => r.json()),
      ]);
      for (const r of routes.get_routes ?? []) this.routes.set(r.id, makeRoute(r));
      for (const s of stops.get_stops ?? stops ?? []) {
        const [x, z] = toLocal(s.lat, s.lng);
        this.stops.set(s.id, { id: s.id, name: s.name, x, z });
      }
      this.drawRoutes();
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
        direction: String(v.direction ?? ''),
      };
      const heading = (Number(v.h ?? 0) * Math.PI) / 180;
      let b = this.buses.get(id);
      const shuttle = capacity > 0 && capacity <= 25;
      if (!b) {
        const mesh = new THREE.Mesh(this.geometryFor(info.route, shuttle), this.material);
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.userData.busId = id;
        this.group.add(mesh);
        const label = document.createElement('button');
        label.className = 'bus-label';
        label.onclick = (e) => { const bb = this.buses.get(id); if (bb) this.onSelect?.(bb.info, e.clientX, e.clientY); };
        this.labelRoot.appendChild(label);
        b = { info, mesh, label, fromS: null, toS: null, fromXZ: new THREE.Vector2(x, z), toXZ: new THREE.Vector2(x, z), t: 1, dur: 1, heading, lastS: null };
        this.buses.set(id, b);
      }
      // a bus that changed route gets that route's stripe
      if (b.info.route?.id !== info.route?.id) b.mesh.geometry = this.geometryFor(info.route, shuttle);
      // start this leg from wherever the bus is shown now
      const cur = this.shownXZ(b);
      b.fromXZ.set(cur.x, cur.z);
      b.fromS = b.toS !== null && b.info.route && info.route && b.info.route.id === info.route.id ? this.shownS(b) : null;
      const p = info.route ? project(info.route, x, z, heading, b.lastS) : null;
      b.toS = p ? p.s : null;
      if (b.toS !== null && b.fromS !== null && info.route) {
        // keep the motion forward on loops, and give up on following the route for implausible jumps
        let ds = b.toS - b.fromS;
        if (info.route.closed) { ds = ((ds % info.route.length) + info.route.length) % info.route.length; if (ds > info.route.length / 2) ds -= info.route.length; }
        if (Math.abs(ds) > 600) b.fromS = null; else b.toS = b.fromS + ds;
      }
      b.lastS = p ? p.s : null;
      b.toXZ.set(x, z);
      b.dur = Math.min(12, Math.max(3, (rx - b.info.receiveTime) / 1000 || POLL_MS / 1000));
      b.t = b.fromS === null && b.lastS === null && now - rx > 60000 ? 1 : 0;
      b.heading = heading;
      b.info = info;
    }
    for (const [id, b] of this.buses) {
      if (!seen.has(id)) { this.group.remove(b.mesh); b.label.remove(); this.buses.delete(id); }
    }
  }

  private shownS(b: Bus): number {
    if (b.fromS === null || b.toS === null) return b.toS ?? 0;
    return b.fromS + (b.toS - b.fromS) * Math.min(1, b.t);
  }

  private shownXZ(b: Bus): { x: number; z: number; dx: number; dz: number } {
    const r = b.info.route;
    if (r && b.toS !== null) {
      const s = b.fromS !== null ? this.shownS(b) : b.toS;
      const a = along(r, s);
      // if the report sits off the drawn line (a detour, or a stop pull-in), blend toward the real position
      if (b.fromS === null && b.t < 1) {
        const f = Math.min(1, b.t);
        return { x: b.fromXZ.x + (a.x - b.fromXZ.x) * f, z: b.fromXZ.y + (a.z - b.fromXZ.y) * f, dx: a.dx, dz: a.dz };
      }
      const forward = b.fromS === null || b.toS >= b.fromS ? 1 : -1;
      return { x: a.x, z: a.z, dx: a.dx * forward, dz: a.dz * forward };
    }
    const f = Math.min(1, b.t);
    return { x: b.fromXZ.x + (b.toXZ.x - b.fromXZ.x) * f, z: b.fromXZ.y + (b.toXZ.y - b.fromXZ.y) * f, dx: Math.sin(b.heading), dz: -Math.cos(b.heading) };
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
      const p = this.shownXZ(b);
      const L = (b.info.capacity > 0 && b.info.capacity <= 25 ? SHUTTLE : FULL).length * 0.4 * scale;
      const len = Math.hypot(p.dx, p.dz) || 1;
      const fx = p.dx / len, fz = p.dz / len;
      const yF = this.surface.at(p.x + fx * L, p.z + fz * L), yB = this.surface.at(p.x - fx * L, p.z - fz * L);
      const y = (yF + yB) / 2;
      b.mesh.position.set(p.x, y + 0.02, p.z);
      const yaw = Math.atan2(fx, fz);
      const pitch = -Math.atan2(yF - yB, 2 * L);
      b.mesh.rotation.set(pitch, yaw, 0, 'YXZ');
      b.mesh.scale.setScalar(scale);
      b.mesh.material = this.material;
      // the label rides above the bus
      v.set(p.x, y + 4.2 * scale, p.z).project(camera);
      const on = v.z < 1 && v.x > -1.1 && v.x < 1.1 && v.y > -1.1 && v.y < 1.1;
      b.label.style.display = on ? '' : 'none';
      if (on) {
        const sx = ((v.x + 1) / 2) * w;
        let sy = ((1 - v.y) / 2) * h;
        const lw = b.label.offsetWidth || 90;
        // step up past any label already placed here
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
    }
  }

  /** The bus under a screen point, if any. */
  pick(ray: THREE.Raycaster): BusInfo | null {
    const hits = ray.intersectObjects([...this.buses.values()].map((b) => b.mesh), false);
    if (!hits.length) return null;
    return this.buses.get(hits[0].object.userData.busId)?.info ?? null;
  }

  stopName(id: number) { return this.stops.get(id)?.name ?? `Stop ${id}`; }
  get count() { return [...this.buses.values()].filter((b) => b.info.inService).length; }
  dispose() { clearInterval(this.timer); }
}
