import { campus } from '../geo.ts';
import type { WeatherState } from '../engine/sky.ts';

/**
 * Live weather for campus. Two sources, both free and keyless:
 *  - Open-Meteo (NOAA HRRR/GFS blend): cloud at three levels, visibility, precipitation, snow depth, wind; hourly
 *    from yesterday to three days ahead, so the sky is right for any moment on the time bar.
 *  - National Weather Service, the observation at Long Island MacArthur Airport (KISP), 13 km away: what is
 *    actually being reported now (cloud layers, present weather, visibility). It overrides the model for the
 *    present hour when it is fresh.
 */

interface Hourly {
  t: number[]; temp: number[]; rh: number[]; precip: number[]; rain: number[]; snowfall: number[]; snowDepth: number[];
  code: number[]; low: number[]; mid: number[]; high: number[]; vis: number[]; wind: number[]; windDir: number[];
}

export interface Observation {
  time: number; text: string; tempC: number | null; windMps: number | null; windFromDeg: number | null;
  visibilityM: number | null; layers: { baseM: number; amount: string }[]; present: string[]; station: string;
}

export interface WeatherReport extends WeatherState {
  label: string; source: string; observedAt: number | null; feelsC: number | null; gustMps: number | null;
}

const WMO: Record<number, string> = {
  0: 'Clear', 1: 'Mostly clear', 2: 'Partly cloudy', 3: 'Overcast', 45: 'Fog', 48: 'Freezing fog',
  51: 'Light drizzle', 53: 'Drizzle', 55: 'Heavy drizzle', 56: 'Freezing drizzle', 57: 'Freezing drizzle',
  61: 'Light rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Freezing rain', 67: 'Freezing rain',
  71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 77: 'Snow grains', 80: 'Rain showers', 81: 'Rain showers', 82: 'Violent showers',
  85: 'Snow showers', 86: 'Heavy snow showers', 95: 'Thunderstorm', 96: 'Thunderstorm, hail', 99: 'Thunderstorm, hail',
};

const AMOUNT: Record<string, number> = { SKC: 0, CLR: 0, FEW: 0.2, SCT: 0.45, BKN: 0.75, OVC: 1, VV: 1 };

export class LiveWeather {
  hourly: Hourly | null = null;
  current: Record<string, number> | null = null;
  currentAt = 0;
  obs: Observation | null = null;
  error: string | null = null;
  onChange?: () => void;
  /** a preview weather laid over the real one (development) */
  override: Partial<WeatherReport> | null = null;
  private timers: number[] = [];

  start() {
    this.fetchModel();
    this.fetchObs();
    this.timers.push(window.setInterval(() => this.fetchModel(), 10 * 60_000));
    this.timers.push(window.setInterval(() => this.fetchObs(), 5 * 60_000));
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { this.fetchModel(); this.fetchObs(); } });
  }

  private async fetchModel() {
    const { lat, lon } = campus.weather;
    const vars = 'temperature_2m,relative_humidity_2m,precipitation,rain,snowfall,snow_depth,weather_code,cloud_cover_low,cloud_cover_mid,cloud_cover_high,visibility,wind_speed_10m,wind_direction_10m';
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=${vars}&current=${vars},apparent_temperature,wind_gusts_10m&past_days=2&forecast_days=3&wind_speed_unit=ms&timezone=GMT&timeformat=unixtime`;
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`Open-Meteo ${r.status}`);
      const j = await r.json();
      const h = j.hourly;
      this.hourly = {
        t: h.time.map((s: number) => s * 1000), temp: h.temperature_2m, rh: h.relative_humidity_2m, precip: h.precipitation,
        rain: h.rain, snowfall: h.snowfall, snowDepth: h.snow_depth, code: h.weather_code, low: h.cloud_cover_low,
        mid: h.cloud_cover_mid, high: h.cloud_cover_high, vis: h.visibility, wind: h.wind_speed_10m, windDir: h.wind_direction_10m,
      };
      this.current = j.current;
      this.currentAt = j.current.time * 1000;
      this.error = null;
      this.onChange?.();
    } catch (e) {
      this.error = String(e);
    }
  }

  private async fetchObs() {
    const st = campus.weather.nwsStation;
    try {
      const r = await fetch(`https://api.weather.gov/stations/${st}/observations/latest`, { headers: { Accept: 'application/geo+json' } });
      if (!r.ok) throw new Error(`NWS ${r.status}`);
      const p = (await r.json()).properties;
      const val = (q: { value: number | null } | undefined) => (q && q.value !== null && q.value !== undefined ? q.value : null);
      const kmh = val(p.windSpeed);
      this.obs = {
        time: Date.parse(p.timestamp), text: p.textDescription ?? '', tempC: val(p.temperature),
        windMps: kmh === null ? null : kmh / 3.6, windFromDeg: val(p.windDirection), visibilityM: val(p.visibility),
        layers: (p.cloudLayers ?? []).map((l: { base: { value: number | null }; amount: string }) => ({ baseM: l.base?.value ?? 0, amount: l.amount })),
        present: (p.presentWeather ?? []).map((w: { rawString?: string; weather?: string; intensity?: string }) => `${w.intensity ?? ''} ${w.weather ?? ''}`.trim()),
        station: st,
      };
      this.onChange?.();
    } catch {
      // the observation only refines the model; without it the model stands
    }
  }

  private interp(arr: number[], ms: number): number {
    const h = this.hourly!;
    const t = h.t;
    if (ms <= t[0]) return arr[0];
    if (ms >= t[t.length - 1]) return arr[arr.length - 1];
    let i = Math.floor((ms - t[0]) / 3600000);
    i = Math.max(0, Math.min(t.length - 2, i));
    const f = (ms - t[i]) / (t[i + 1] - t[i]);
    return arr[i] + (arr[i + 1] - arr[i]) * f;
  }

  private nearest(arr: number[], ms: number): number {
    const h = this.hourly!;
    const i = Math.max(0, Math.min(h.t.length - 1, Math.round((ms - h.t[0]) / 3600000)));
    return arr[i];
  }

  /** The weather at a moment: the model's hours, with the live observation folded in near the present. */
  at(ms: number): WeatherReport {
    const r = this.real(ms);
    return this.override ? { ...r, ...this.override, source: 'Preview (not live)' } : r;
  }

  private real(ms: number): WeatherReport {
    if (!this.hourly) return fallback();
    const h = this.hourly;
    const I = (a: number[]) => this.interp(a, ms);
    // precipitation in Open-Meteo hourly is the total over the hour ending at the stamp
    const precip = this.interp(h.precip, ms + 3600000 * 0.5);
    const snowfall = this.interp(h.snowfall, ms + 3600000 * 0.5);
    let code = this.nearest(h.code, ms + 1800000);
    // wet ground lingers after rain: the last three hours, drying faster when warm
    let wetSum = 0;
    for (let k = 0; k < 4; k++) wetSum += this.interp(h.rain, ms - k * 3600000) * (1 - k * 0.22);
    const tempC = I(h.temp);
    const r: WeatherReport = {
      cloudLow: I(h.low) / 100, cloudMid: I(h.mid) / 100, cloudHigh: I(h.high) / 100,
      visibilityM: I(h.vis), humidity: I(h.rh) / 100, precipMmH: precip, snowfallCmH: snowfall, snowDepthM: Math.max(0, I(h.snowDepth)),
      windMps: I(h.wind), windFromDeg: circInterp(h.windDir, h.t, ms), tempC, code, thunder: code >= 95,
      label: WMO[code] ?? '', source: 'Open-Meteo model', observedAt: null, feelsC: null, gustMps: null,
    };
    r.humidity = Math.min(1, r.humidity);
    const nearNow = Math.abs(ms - Date.now()) < 50 * 60000;
    if (nearNow && this.current) {
      const c = this.current;
      r.tempC = c.temperature_2m; r.windMps = c.wind_speed_10m; r.windFromDeg = c.wind_direction_10m;
      r.cloudLow = c.cloud_cover_low / 100; r.cloudMid = c.cloud_cover_mid / 100; r.cloudHigh = c.cloud_cover_high / 100;
      r.visibilityM = c.visibility; r.precipMmH = c.precipitation * 4; r.snowfallCmH = c.snowfall * 4; code = c.weather_code; r.code = code;
      r.thunder = code >= 95; r.label = WMO[code] ?? r.label; r.feelsC = c.apparent_temperature; r.gustMps = c.wind_gusts_10m;
      r.source = 'Open-Meteo, now';
    }
    const o = this.obs;
    if (nearNow && o && Date.now() - o.time < 100 * 60000) {
      if (o.tempC !== null) r.tempC = o.tempC;
      if (o.windMps !== null) r.windMps = o.windMps;
      if (o.windFromDeg !== null) r.windFromDeg = o.windFromDeg;
      if (o.visibilityM !== null) r.visibilityM = Math.max(o.visibilityM, 200);
      // reported cloud layers, by height: low below 2 km, middle below 6 km. "Clear" in a METAR only means
      // nothing below 3.7 km, so the model keeps the high cloud.
      if (o.layers.length) {
        let lo = 0, mi = 0;
        for (const l of o.layers) {
          const a = AMOUNT[l.amount] ?? 0;
          if (l.baseM < 2000) lo = Math.max(lo, a); else if (l.baseM < 6000) mi = Math.max(mi, a);
        }
        r.cloudLow = lo; r.cloudMid = Math.max(mi, r.cloudMid * (lo > 0.9 ? 1 : 0.6));
      }
      const pw = o.present.join(' ').toLowerCase();
      if (/rain|drizzle|snow|thunder|ice|sleet/.test(pw)) {
        const heavy = /heavy/.test(pw) ? 6 : /light/.test(pw) ? 0.8 : 2.5;
        if (/snow/.test(pw)) r.snowfallCmH = Math.max(r.snowfallCmH, heavy * 0.6);
        r.precipMmH = Math.max(r.precipMmH, heavy);
        if (/thunder/.test(pw)) r.thunder = true;
      } else if (o.layers.length || o.text) {
        // observed dry: no falling precipitation regardless of the model
        r.precipMmH = 0; r.snowfallCmH = 0;
      }
      if (o.text) r.label = o.text;
      r.source = `NWS ${o.station} observation`;
      r.observedAt = o.time;
    }
    (r as WeatherReport & { wetSum: number }).wetSum = wetSum;
    return r;
  }
}

export const PRESETS: Record<string, Partial<WeatherReport> & { wetSum?: number }> = {
  clear: { cloudLow: 0, cloudMid: 0, cloudHigh: 0.05, visibilityM: 30000, precipMmH: 0, snowfallCmH: 0, code: 0, label: 'Clear', thunder: false, wetSum: 0 },
  partly: { cloudLow: 0.45, cloudMid: 0.2, cloudHigh: 0.3, visibilityM: 25000, precipMmH: 0, snowfallCmH: 0, code: 2, label: 'Partly cloudy', thunder: false, wetSum: 0 },
  overcast: { cloudLow: 1, cloudMid: 0.8, cloudHigh: 0.5, visibilityM: 14000, precipMmH: 0, snowfallCmH: 0, code: 3, label: 'Overcast', thunder: false, wetSum: 0 },
  rain: { cloudLow: 1, cloudMid: 0.9, cloudHigh: 0.6, visibilityM: 5000, humidity: 0.95, precipMmH: 4, snowfallCmH: 0, code: 63, label: 'Rain', thunder: false, wetSum: 3, tempC: 9 },
  storm: { cloudLow: 1, cloudMid: 1, cloudHigh: 0.8, visibilityM: 3000, humidity: 0.95, precipMmH: 12, snowfallCmH: 0, code: 95, label: 'Thunderstorm', thunder: true, wetSum: 6, windMps: 12, tempC: 22 },
  snow: { cloudLow: 1, cloudMid: 0.9, cloudHigh: 0.5, visibilityM: 1800, humidity: 0.9, precipMmH: 1.5, snowfallCmH: 1.5, snowDepthM: 0.12, code: 73, label: 'Snow', thunder: false, wetSum: 0, tempC: -2 },
  fog: { cloudLow: 1, cloudMid: 0.2, cloudHigh: 0, visibilityM: 350, humidity: 1, precipMmH: 0, snowfallCmH: 0, code: 45, label: 'Fog', thunder: false, wetSum: 0.6 },
};

function circInterp(deg: number[], t: number[], ms: number) {
  if (ms <= t[0]) return deg[0];
  if (ms >= t[t.length - 1]) return deg[deg.length - 1];
  const i = Math.max(0, Math.min(t.length - 2, Math.floor((ms - t[0]) / 3600000)));
  const f = (ms - t[i]) / (t[i + 1] - t[i]);
  let d = deg[i + 1] - deg[i];
  d = ((d + 540) % 360) - 180;
  return (deg[i] + d * f + 360) % 360;
}

function fallback(): WeatherReport {
  return {
    cloudLow: 0.15, cloudMid: 0.05, cloudHigh: 0.1, visibilityM: 20000, humidity: 0.6, precipMmH: 0, snowfallCmH: 0, snowDepthM: 0,
    windMps: 3, windFromDeg: 270, tempC: 10, code: 1, thunder: false, label: 'Loading weather', source: '', observedAt: null, feelsC: null, gustMps: null,
  };
}

/** Leaves by the day of the year, on a Long Island calendar: out in early May, colour late October, gone by Thanksgiving. */
export function season(doy: number) {
  const s = (a: number, b: number, x: number) => Math.min(1, Math.max(0, (x - a) / (b - a)));
  const leafOut = s(108, 140, doy);
  const drop = s(298, 326, doy);
  const autumn = s(276, 300, doy) * (1 - s(318, 330, doy));
  return { leaf: leafOut * (1 - drop), autumn };
}
