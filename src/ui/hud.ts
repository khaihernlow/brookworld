import { skyAt, localClock } from '../astro.ts';
import { CENTER, TZ } from '../geo.ts';
import type { WeatherReport } from '../live/weather.ts';
import type { View } from '../engine/controls.ts';

/** The page around the scene. Every string from a feed goes through textContent. */

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, parent?: HTMLElement, text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  parent?.appendChild(e);
  return e;
};

const fmtTime = (ms: number) => new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).format(ms);
const fmtDay = (ms: number) => new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric' }).format(ms);
const cToF = (c: number) => Math.round(c * 9 / 5 + 32);
const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
const compass = (deg: number) => COMPASS[Math.round(((deg % 360) + 360) % 360 / 22.5) % 16];

/** Sunrise and sunset for the local day containing ms (apparent upper limb on the horizon). */
export function sunTimes(ms: number) {
  const hour = localClock(ms, TZ).hour;
  const midnight = ms - hour * 3600000;
  const alt = (t: number) => (skyAt(t, CENTER.lat, CENTER.lon).sun.alt * 180) / Math.PI + 0.27;
  const find = (a: number, b: number) => {
    for (let i = 0; i < 30; i++) { const m = (a + b) / 2; if (Math.sign(alt(m)) === Math.sign(alt(a))) a = m; else b = m; }
    return (a + b) / 2;
  };
  let rise: number | null = null, set: number | null = null;
  const step = 10 * 60000;
  for (let t = midnight; t < midnight + 86400000; t += step) {
    const a0 = alt(t), a1 = alt(t + step);
    if (a0 < 0 && a1 >= 0) rise = find(t, t + step);
    if (a0 >= 0 && a1 < 0) set = find(t, t + step);
  }
  return { rise, set };
}

const MOON_NAMES = ['New moon', 'Waxing crescent', 'First quarter', 'Waxing gibbous', 'Full moon', 'Waning gibbous', 'Last quarter', 'Waning crescent'];
const moonName = (phase: number) => MOON_NAMES[Math.round(phase * 8) % 8];

function wxIcon(code: number, night: boolean, cloud: number): string {
  // small line icons, drawn here so nothing is fetched
  const sun = night
    ? '<path d="M22 19.5A9 9 0 0 1 12.5 6a8 8 0 1 0 9.5 13.5z" fill="#e8e4d8"/>'
    : '<circle cx="14" cy="13" r="5.5" fill="#ffd27a"/><g stroke="#ffd27a" stroke-width="2" stroke-linecap="round"><path d="M14 2.5v2.5M14 21v2.5M3.5 13H6M22 13h2.5M6.6 5.6l1.8 1.8M19.6 18.6l1.8 1.8M6.6 20.4l1.8-1.8M19.6 7.4l1.8-1.8"/></g>';
  const cl = '<path d="M10 28h17a6 6 0 0 0 0-12 8 8 0 0 0-15.2 2.4A5 5 0 0 0 10 28z" fill="#cfd6de"/>';
  const rain = '<g stroke="#8fc3ff" stroke-width="2" stroke-linecap="round"><path d="M13 31l-1.5 3M19 31l-1.5 3M25 31l-1.5 3"/></g>';
  const snow = '<g fill="#fff"><circle cx="13" cy="32" r="1.4"/><circle cx="19" cy="33" r="1.4"/><circle cx="25" cy="32" r="1.4"/></g>';
  const bolt = '<path d="M20 26l-4 7h4l-2 5 6-8h-4l2-4z" fill="#ffd27a"/>';
  let body = '';
  if (code >= 95) body = cl + bolt;
  else if ((code >= 71 && code <= 77) || code === 85 || code === 86) body = cl + snow;
  else if (code >= 51) body = cl + rain;
  else if (code === 45 || code === 48) body = '<g stroke="#cfd6de" stroke-width="2.4" stroke-linecap="round"><path d="M6 14h26M9 20h22M6 26h26"/></g>';
  else if (cloud > 0.85) body = cl;
  else if (cloud > 0.3) body = sun + cl;
  else body = sun;
  return `<svg viewBox="0 0 38 38" class="icon" aria-hidden="true">${body}</svg>`;
}

export interface HudCallbacks {
  goLive(): void;
  setOffset(minutes: number): void;
  setSpeed(speed: number): void;
  flyTo(v: View): void;
}

export class Hud {
  private when: HTMLElement;
  private whenDay: HTMLElement;
  private liveBtn: HTMLButtonElement;
  private slider: HTMLInputElement;
  private daylight: HTMLElement;
  private ticks: HTMLElement;
  private nowMark: HTMLElement;
  private speedBtns: HTMLButtonElement[] = [];
  private wx: HTMLElement;
  private card: HTMLElement;
  private stats: HTMLElement;
  private loader: HTMLElement;
  private loaderBar: HTMLElement;
  private lastGradient = 0;
  private dragging = false;
  readonly minOffset = -47 * 60;
  readonly maxOffset = 71 * 60;

  constructor(root: HTMLElement, cb: HudCallbacks, places: [string, View][], credits: string[]) {
    // loader
    this.loader = el('div', '', document.body);
    this.loader.id = 'loader';
    const lb = el('div', 'box', this.loader);
    el('h1', '', lb, 'BrookWorld');
    el('p', '', lb, 'Stony Brook University, as it is right now');
    const bar = el('div', 'bar', lb);
    this.loaderBar = el('i', '', bar);

    // brand
    const brand = el('div', 'glass', root);
    brand.id = 'brand';
    const mark = el('div', 'mark', brand);
    mark.innerHTML = '<svg width="18" height="18" viewBox="0 0 32 32"><path d="M3 25l8-12 5 6 4-5 9 11z" fill="#fff"/><circle cx="23" cy="8" r="3" fill="#ffd27a"/></svg>';
    const bt = el('div', '', brand);
    el('h1', '', bt, 'BrookWorld');
    el('p', '', bt, 'Stony Brook University · live');

    // weather
    this.wx = el('div', 'glass collapsed', root);
    this.wx.id = 'wx';

    // time bar
    const tb = el('div', 'glass', root);
    tb.id = 'timebar';
    const top = el('div', 'top', tb);
    this.liveBtn = el('button', 'live on', top) as HTMLButtonElement;
    el('i', '', this.liveBtn);
    this.liveBtn.append('LIVE');
    this.liveBtn.title = 'Back to now';
    this.liveBtn.onclick = () => cb.goLive();
    this.when = el('div', 'when', top);
    this.whenDay = el('span', '', undefined);
    const speeds = el('div', 'speeds', top);
    const sp: [string, number, string][] = [['❚❚', 0, 'Pause'], ['▶', 1, 'Real time'], ['60×', 60, 'A minute a second'], ['1h/s', 3600, 'An hour a second']];
    for (const [label, s, title] of sp) {
      const b = el('button', '', speeds, label) as HTMLButtonElement;
      b.title = title;
      b.onclick = () => cb.setSpeed(s);
      b.dataset.speed = String(s);
      this.speedBtns.push(b);
    }
    const track = el('div', 'track', tb);
    this.daylight = el('div', 'daylight', track);
    this.nowMark = el('div', 'now', track);
    this.ticks = el('div', 'ticks', track);
    this.slider = el('input', '', track) as HTMLInputElement;
    this.slider.type = 'range';
    this.slider.min = String(this.minOffset);
    this.slider.max = String(this.maxOffset);
    this.slider.step = '5';
    this.slider.value = '0';
    this.slider.setAttribute('aria-label', 'Time');
    this.slider.addEventListener('input', () => cb.setOffset(+this.slider.value));
    this.slider.addEventListener('pointerdown', () => (this.dragging = true));
    addEventListener('pointerup', () => (this.dragging = false));
    addEventListener('keydown', (e) => {
      if (e.target instanceof HTMLInputElement && e.target !== this.slider) return;
      if (e.key === 'l') cb.goLive();
      if (e.key === ',' || e.key === '<') cb.setOffset(+this.slider.value - 60);
      if (e.key === '.' || e.key === '>') cb.setOffset(+this.slider.value + 60);
    });

    // places
    const pb = el('button', 'glass', root) as HTMLButtonElement;
    pb.id = 'placesBtn';
    pb.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M12 21s-7-6.2-7-11.5A7 7 0 0 1 19 9.5C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/></svg>';
    pb.append('Places');
    const pl = el('div', 'glass', root);
    pl.id = 'places';
    pb.onclick = () => pl.classList.toggle('open');
    for (const [name, v] of places) {
      const b = el('button', '', pl, name) as HTMLButtonElement;
      b.onclick = () => { cb.flyTo(v); pl.classList.remove('open'); };
    }

    // building card
    this.card = el('div', 'glass', root);
    this.card.id = 'card';

    // credits and stats
    const cr = el('div', '', root);
    cr.id = 'credit';
    cr.textContent = credits.join(' · ');
    this.stats = el('div', 'glass', root);
    this.stats.id = 'stats';
    addEventListener('keydown', (e) => { if (e.key === '`') this.stats.classList.toggle('show'); });
  }

  progress(f: number) { this.loaderBar.style.width = `${Math.round(f * 100)}%`; }
  ready() { this.loader.classList.add('done'); setTimeout(() => this.loader.remove(), 1000); }
  fail(msg: string) { const e = el('div', 'err', this.loader.querySelector('.box') as HTMLElement); e.textContent = msg; }

  /** Updates the time bar for a moment. */
  time(simMs: number, live: boolean, speed: number, offsetMin: number) {
    this.when.textContent = fmtTime(simMs);
    this.whenDay.textContent = fmtDay(simMs);
    this.when.appendChild(this.whenDay);
    this.liveBtn.classList.toggle('on', live);
    if (!this.dragging) this.slider.value = String(Math.round(offsetMin));
    for (const b of this.speedBtns) b.classList.toggle('on', !live && +b.dataset.speed! === speed || live && b.dataset.speed === '1');
    const nowPct = (-this.minOffset / (this.maxOffset - this.minOffset)) * 100;
    this.nowMark.style.left = `calc(9px + (100% - 18px) * ${nowPct / 100})`;
    // the daylight strip: night, twilight and day along the whole range, redrawn each minute
    const realNow = Date.now();
    if (realNow - this.lastGradient > 60000) {
      this.lastGradient = realNow;
      const stops: string[] = [];
      const N = 96;
      for (let i = 0; i <= N; i++) {
        const t = realNow + (this.minOffset + ((this.maxOffset - this.minOffset) * i) / N) * 60000;
        const a = (skyAt(t, CENTER.lat, CENTER.lon).sun.alt * 180) / Math.PI;
        const c = a > 6 ? '#8fb8e0' : a > 0 ? '#e9a66b' : a > -6 ? '#5d4a7a' : a > -12 ? '#2c3150' : '#151a2b';
        stops.push(`${c} ${((i / N) * 100).toFixed(1)}%`);
      }
      this.daylight.style.background = `linear-gradient(90deg, ${stops.join(',')})`;
      this.ticks.replaceChildren();
      // a tick at each local midnight
      for (let m = this.minOffset; m <= this.maxOffset; m += 15) {
        const t = realNow + m * 60000;
        const lc = localClock(t, TZ);
        if (lc.hour < 0.25) {
          const s = el('span', '', this.ticks, fmtDay(t).split(',')[0]);
          s.style.left = `${((m - this.minOffset) / (this.maxOffset - this.minOffset)) * 100}%`;
        }
      }
    }
  }

  weather(w: WeatherReport, simMs: number, note?: string) {
    const sky = skyAt(simMs, CENTER.lat, CENTER.lon);
    const night = sky.sun.alt < 0;
    const { rise, set } = sunTimes(simMs);
    const cloud = Math.max(w.cloudLow, w.cloudMid * 0.9, w.cloudHigh * 0.5);
    this.wx.replaceChildren();
    const row = el('div', 'row', this.wx);
    row.insertAdjacentHTML('beforeend', wxIcon(w.code, night, cloud));
    const t = el('div', 'temp', row, `${cToF(w.tempC)}°`);
    el('small', '', t, `F · ${Math.round(w.tempC)}°C`);
    const c = el('div', 'cond', this.wx);
    el('b', '', c, w.label || '—');
    const mph = Math.round(w.windMps * 2.237);
    c.append(mph < 1 ? 'Calm' : `Wind ${compass(w.windFromDeg)} ${mph} mph${w.gustMps && w.gustMps * 2.237 > mph + 5 ? `, gusts ${Math.round(w.gustMps * 2.237)}` : ''}`);
    const more = el('div', 'more', this.wx);
    const item = (k: string, v: string) => { const d = el('div', '', more); el('span', '', d, k); d.append(v); };
    item('Sunrise', rise ? fmtTime(rise) : '—');
    item('Sunset', set ? fmtTime(set) : '—');
    item('Clouds', `${Math.round(w.cloudLow * 100)} / ${Math.round(w.cloudMid * 100)} / ${Math.round(w.cloudHigh * 100)} %`);
    item('Visibility', w.visibilityM >= 16000 ? '10+ mi' : `${(w.visibilityM / 1609).toFixed(1)} mi`);
    item('Humidity', `${Math.round(w.humidity * 100)}%`);
    item('Moon', `${moonName(sky.moon.phase)}, ${Math.round(sky.moon.illum * 100)}%`);
    if (w.precipMmH > 0.05) item('Precipitation', `${(w.precipMmH / 25.4).toFixed(2)} in/h`);
    if (w.snowDepthM > 0.005) item('Snow on ground', `${(w.snowDepthM * 39.37).toFixed(1)} in`);
    const src = el('div', 'src', more);
    src.textContent = (note ? note + ' · ' : '') + (w.observedAt ? `${w.source}, ${Math.round((Date.now() - w.observedAt) / 60000)} min ago` : w.source);
    const tg = el('button', 'toggle', this.wx) as HTMLButtonElement;
    tg.setAttribute('aria-label', 'More weather');
    tg.onclick = () => this.wx.classList.toggle('collapsed');
  }

  showCard(x: number, y: number, title: string, lines: string[]) {
    this.card.replaceChildren();
    el('h3', '', this.card, title);
    for (const l of lines) el('p', '', this.card, l);
    const cx = Math.min(Math.max(x, 110), innerWidth - 110);
    this.card.style.left = `${cx}px`;
    this.card.style.top = `${Math.max(y, 120)}px`;
    this.card.classList.remove('show');
    void this.card.offsetWidth;
    this.card.classList.add('show');
  }
  hideCard() { this.card.classList.remove('show'); }

  setStats(s: string) { if (this.stats.classList.contains('show')) this.stats.textContent = s; }
}
