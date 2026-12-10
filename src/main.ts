import './style.css';
import { loadCampus } from './data/campus.ts';
import { Engine } from './engine/engine.ts';
import type { View } from './engine/controls.ts';
import { LiveWeather, PRESETS } from './live/weather.ts';
import { BusLayer, type BusInfo } from './live/buses.ts';
import * as THREE from 'three';
import { Hud } from './ui/hud.ts';
import { buildSettingsPanel, loadSettings } from './ui/settings.ts';
import { localClock } from './astro.ts';
import { TZ } from './geo.ts';
import type { WeatherReport } from './live/weather.ts';
import { U } from './engine/shared.ts';

/**
 * BrookWorld: a 3D Stony Brook University campus on live data. The clock is real time unless the time bar says
 * otherwise; the sky, the light and the weather all follow the clock.
 */

const PLACES: [string, View][] = [
  ['Whole campus', { x: 150, z: 0, dist: 2900, az: 12, tilt: 48 }],
  ['Academic Mall', { x: 40, z: -175, dist: 430, az: 205, tilt: 60 }],
  ['Walk the Mall', { x: 70, z: -240, dist: 30, az: 200, tilt: 83 }],
  ['Stony Brook LIRR station', { x: -380, z: -815, dist: 320, az: 140, tilt: 62 }],
  ['LaValle Stadium', { x: -90, z: -505, dist: 480, az: 35, tilt: 55 }],
  ['Roth Pond', { x: -70, z: 255, dist: 330, az: 335, tilt: 62 }],
  ['Charles B. Wang Center', { x: 270, z: -210, dist: 260, az: 300, tilt: 62 }],
  ['Student Activities Center', { x: -60, z: -60, dist: 300, az: 220, tilt: 60 }],
  ['Health Sciences tower', { x: 580, z: 450, dist: 750, az: 320, tilt: 55 }],
];

const OPEN: View = { x: 60, z: -120, dist: 1250, az: 28, tilt: 57 };
const OPEN_PHONE: View = { x: 60, z: -120, dist: 1700, az: 28, tilt: 52 };

const clock = { live: true, simMs: Date.now(), speed: 1, jumped: true };
const params = new URLSearchParams(location.search);
// ?t=2026-12-10T21:30 (campus time) or an ISO stamp with a zone: start paused at that moment
if (params.get('t')) {
  const raw = params.get('t')!;
  const t = /[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? Date.parse(raw) : Date.parse(raw + '-05:00');
  if (!Number.isNaN(t)) { clock.live = false; clock.simMs = t; clock.speed = 0; }
}

const settings = loadSettings();
// a chosen graphics quality applies from the start (the engine reads ?q=)
if (settings.quality !== 'auto' && !params.get('q')) {
  params.set('q', settings.quality);
  history.replaceState(null, '', `${location.pathname}?${params.toString()}${location.hash}`);
}

/** The weather the scene shows: live, or clear skies when live weather is turned off in Settings. */
function shownWeather(rep: WeatherReport): WeatherReport {
  if (settings.liveWeather) return rep;
  return { ...rep, cloudLow: 0.05, cloudMid: 0, cloudHigh: 0.1, visibilityM: 30000, precipMmH: 0, snowfallCmH: 0, snowDepthM: 0, thunder: false, code: 0, wetSum: 0 } as WeatherReport;
}

function viewFromHash(): View | null {
  const m = location.hash.match(/^#(-?[\d.]+),(-?[\d.]+),([\d.]+),(-?[\d.]+),([\d.]+)/);
  if (!m) return null;
  const [x, z, dist, az, tilt] = m.slice(1).map(Number);
  return { x, z, dist, az, tilt };
}

async function main() {
  const canvas = document.getElementById('scene') as HTMLCanvasElement;
  const root = document.getElementById('ui')!;
  let engine: Engine | null = null;
  const weather = new LiveWeather();
  // ?wx=rain|snow|storm|fog|overcast|clear: preview a weather (a development aid; the page says so)
  const preset = params.get('wx');
  if (preset && PRESETS[preset]) weather.override = PRESETS[preset];

  const hud = new Hud(root, {
    goLive() { clock.live = true; clock.speed = 1; clock.jumped = true; },
    setOffset(min: number) {
      clock.live = false;
      clock.simMs = Date.now() + Math.max(hud.minOffset, Math.min(hud.maxOffset, min)) * 60000;
      if (clock.speed === 1) clock.speed = 0;
      clock.jumped = true;
    },
    setSpeed(s: number) {
      if (s === 1 && !clock.live && Math.abs(clock.simMs - Date.now()) < 60000) { clock.live = true; return; }
      if (clock.live && s !== 1) { clock.live = false; clock.simMs = Date.now(); }
      clock.speed = s;
    },
    flyTo(v: View) { engine?.controls.setView(v); },
  }, PLACES, ['© OpenStreetMap contributors', 'USGS 3DEP LiDAR', 'Open-Meteo', 'NOAA/NWS']);

  let campus;
  try {
    campus = await loadCampus((f) => hud.progress(f * 0.85));
  } catch (e) {
    hud.fail(`Could not load the campus: ${e}`);
    return;
  }
  try {
    engine = new Engine(canvas, campus.doc, campus.ground, campus.trees, campus.furniture);
  } catch (e) {
    hud.fail(`This device could not start the 3D view (${e}). WebGL 2 is required.`);
    return;
  }
  const eng = engine;
  hud.progress(1);
  const phone = innerWidth < 700;
  eng.controls.setView(viewFromHash() ?? (phone ? OPEN_PHONE : OPEN), false);

  weather.start();

  // live campus buses
  const roads = campus.doc.lines.filter((l) => l.k === 'road' && !l.tunnel).map((l) => l.p);
  const buses = new BusLayer(eng.surface, campus.doc.extent, root, roads);
  eng.scene.add(buses.group);
  eng.layers.push(buses);
  const busCard = (b: BusInfo, x: number, y: number) => {
    const r = b.route;
    const lines: string[] = [];
    lines.push(`Bus ${b.id}${b.capacity ? ` · ${b.load} of ${b.capacity} aboard` : ''}`);
    if (b.atStop !== null) lines.push(`At ${buses.stopName(b.atStop)}`);
    for (const e of b.etas.slice(0, 3)) lines.push(`${buses.stopName(e.stopID)} · ${e.minutes <= 0 ? 'now' : `${e.minutes} min`}${e.time ? ` (${e.time})` : ''}`);
    const ago = Math.max(0, Math.round((Date.now() - b.receiveTime) / 1000));
    lines.push(`Reported ${ago < 60 ? `${ago} s` : `${Math.round(ago / 60)} min`} ago · ETA Spot`);
    hud.showCard(x, y, r ? r.name : 'Not in service', lines);
  };
  buses.onSelect = busCard;
  buses.start();
  let lastWx = 0, lastHud = 0, lastHash = 0, lastStats = 0;
  weather.onChange = () => { lastWx = 0; };

  // tap or click a building for its card
  let down: { x: number; y: number; t: number } | null = null;
  canvas.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY, t: performance.now() }; });
  canvas.addEventListener('pointerup', (e) => {
    if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6 || performance.now() - down.t > 400) { down = null; return; }
    down = null;
    const rect = canvas.getBoundingClientRect();
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1), eng.camera);
    const bus = buses.pick(ray);
    if (bus) { busCard(bus, e.clientX, e.clientY); return; }
    const stop = buses.pickStop(ray);
    if (stop) {
      const lines = stop.arrivals.slice(0, 5).map((a) => `${a.route.name} · ${a.minutes <= 0 ? 'arriving' : `${a.minutes} min`}${a.time ? ` (${a.time})` : ''}`);
      hud.showCard(e.clientX, e.clientY, stop.stop.name, lines.length ? lines : ['No buses due in the next few stops']);
      return;
    }
    const p = eng.pick(e.clientX, e.clientY);
    if (!p) { hud.hideCard(); return; }
    const b = p.building;
    const top = Math.max(b.y, ...(b.parts?.map((q) => q.y) ?? []));
    const h = top - b.g - 0.4;
    const kind = b.k === 'yes' ? 'Building' : b.k.charAt(0).toUpperCase() + b.k.slice(1).replace(/_/g, ' ');
    hud.showCard(e.clientX, e.clientY, b.n ?? kind, [
      b.n ? kind : '',
      `${Math.round(h)} m tall (${Math.round(h * 3.281)} ft)`,
      b.est ? `Height estimated: not in the ${campus.doc.lidarSurvey ?? '2014'} LiDAR survey` : `Height measured by LiDAR (${campus.doc.lidarSurvey ?? '2014'})`,
    ].filter(Boolean));
  });

  eng.onBeforeFrame = (dt) => {
    const now = Date.now();
    if (clock.live) clock.simMs = now;
    else clock.simMs += dt * 1000 * clock.speed;
    // stay inside the weather window
    const lo = now + hud.minOffset * 60000, hi = now + hud.maxOffset * 60000;
    if (clock.simMs > hi) { clock.simMs = hi; clock.speed = 0; }
    if (clock.simMs < lo) clock.simMs = lo;
    eng.simMs = clock.simMs;
    // time of day off: the light holds at the chosen hour of the day shown
    eng.lightMs = settings.liveTime ? null : clock.simMs + (settings.fixedHour - localClock(clock.simMs, TZ).hour) * 3600000;
    buses.setLive(Math.abs(clock.simMs - now) < 2 * 60000);
    const jumped = clock.jumped;
    clock.jumped = false;
    // the weather for the moment shown: re-read often while time runs fast
    const t = performance.now();
    const every = clock.live ? 5000 : clock.speed > 60 ? 100 : 1000;
    if (t - lastWx > every || jumped) {
      const rep = weather.at(clock.simMs);
      eng.weather = shownWeather(rep);
      lastWx = t;
      hud.weather(rep, clock.simMs, settings.liveWeather ? undefined : 'Live weather off: showing clear skies');
    }
    if (t - lastHud > 250 || jumped) {
      hud.time(clock.simMs, clock.live, clock.speed, (clock.simMs - now) / 60000);
      lastHud = t;
    }
    return jumped;
  };

  eng.onFrame = () => {
    const t = performance.now();
    if (t - lastStats > 500) {
      hud.setStats(`${eng.tier.name} · ${eng.fps.toFixed(0)} fps · ${eng.renderer.info.render.calls} calls · ${(eng.renderer.info.render.triangles / 1e6).toFixed(2)}M tris`);
      lastStats = t;
    }
    if (t - lastHash > 1500 && t - eng.controls.lastInput > 800 && eng.controls.lastInput > 0) {
      const v = eng.controls.getView();
      history.replaceState(null, '', `#${v.x.toFixed(0)},${v.z.toFixed(0)},${v.dist.toFixed(0)},${v.az.toFixed(0)},${v.tilt.toFixed(0)}`);
      lastHash = t;
    }
  };

  eng.weather = shownWeather(weather.at(clock.simMs));
  buildSettingsPanel(root, settings, () => { lastWx = 0; clock.jumped = true; });
  eng.frame();
  eng.start();
  hud.ready();
  (window as unknown as { bw: unknown }).bw = { engine: eng, clock, weather, U, buses };
}

main();
