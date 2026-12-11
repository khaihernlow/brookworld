/**
 * Sun and Moon for a time and place, after the formulas in Meeus' Astronomical Algorithms (as used by SunCalc),
 * with atmospheric refraction. Good to about 0.01 deg for the Sun and 0.3 deg for the Moon: well below what a
 * shadow or the sky can show.
 */
const RAD = Math.PI / 180;
const DAY_MS = 86400000;
const J1970 = 2440588;
const J2000 = 2451545;
const E = RAD * 23.4397; // obliquity of the ecliptic

const toDays = (ms: number) => ms / DAY_MS - 0.5 + J1970 - J2000;
const rightAscension = (l: number, b: number) => Math.atan2(Math.sin(l) * Math.cos(E) - Math.tan(b) * Math.sin(E), Math.cos(l));
const declination = (l: number, b: number) => Math.asin(Math.sin(b) * Math.cos(E) + Math.cos(b) * Math.sin(E) * Math.sin(l));
const siderealTime = (d: number, lw: number) => RAD * (280.16 + 360.9856235 * d) - lw;

function sunCoords(d: number) {
  const M = RAD * (357.5291 + 0.98560028 * d);
  const C = RAD * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
  const L = M + C + RAD * 102.9372 + Math.PI;
  return { dec: declination(L, 0), ra: rightAscension(L, 0), L };
}

function moonCoords(d: number) {
  const L = RAD * (218.316 + 13.176396 * d);
  const M = RAD * (134.963 + 13.064993 * d);
  const F = RAD * (93.272 + 13.22935 * d);
  const l = L + RAD * 6.289 * Math.sin(M);
  const b = RAD * 5.128 * Math.sin(F);
  return { ra: rightAscension(l, b), dec: declination(l, b), dist: 385001 - 20905 * Math.cos(M) };
}

/** Refraction lifts a body near the horizon by up to about half a degree (Saemundsson). */
function refraction(alt: number) {
  const h = Math.max(alt / RAD, -1.9);
  return (RAD * (1.02 / Math.tan(RAD * (h + 10.3 / (h + 5.11))))) / 60;
}

function horizontal(ra: number, dec: number, lst: number, phi: number) {
  const H = lst - ra;
  const alt = Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(H));
  // azimuth from north, clockwise (east = 90 deg)
  const az = Math.atan2(Math.sin(H), Math.cos(H) * Math.sin(phi) - Math.tan(dec) * Math.cos(phi)) + Math.PI;
  return { alt: alt + refraction(alt), az };
}

export interface Sky {
  /** Altitude and azimuth in radians; azimuth from north through east. */
  sun: { alt: number; az: number };
  moon: { alt: number; az: number; illum: number; phase: number; dist: number };
  /** Local sidereal time in radians, for turning the stars. */
  lst: number;
}

export function skyAt(ms: number, lat: number, lon: number): Sky {
  const d = toDays(ms);
  const lw = RAD * -lon;
  const phi = RAD * lat;
  const lst = siderealTime(d, lw);
  const s = sunCoords(d);
  const m = moonCoords(d);
  const sun = horizontal(s.ra, s.dec, lst, phi);
  const moonH = horizontal(m.ra, m.dec, lst, phi);
  // illuminated fraction and phase (0 new, 0.5 full)
  const sdist = 149598000;
  const psi = Math.acos(Math.sin(s.dec) * Math.sin(m.dec) + Math.cos(s.dec) * Math.cos(m.dec) * Math.cos(s.ra - m.ra));
  const inc = Math.atan2(sdist * Math.sin(psi), m.dist - sdist * Math.cos(psi));
  const angle = Math.atan2(Math.cos(s.dec) * Math.sin(s.ra - m.ra), Math.sin(s.dec) * Math.cos(m.dec) - Math.cos(s.dec) * Math.sin(m.dec) * Math.cos(s.ra - m.ra));
  const illum = (1 + Math.cos(inc)) / 2;
  const phase = 0.5 + (0.5 * inc * (angle < 0 ? -1 : 1)) / Math.PI;
  return { sun, moon: { ...moonH, illum, phase, dist: m.dist }, lst };
}

/** Unit vector in the local frame (x east, y up, z south) for an altitude and azimuth. */
export function dirFromAltAz<T extends { x: number; y: number; z: number }>(alt: number, az: number, out: T): T {
  const c = Math.cos(alt);
  out.x = Math.sin(az) * c;
  out.y = Math.sin(alt);
  out.z = -Math.cos(az) * c;
  return out;
}

/**
 * Rows of the matrix that turns a local direction into equatorial coordinates (x toward RA 0h, z toward the
 * celestial pole), so a star field fixed in RA and declination turns with the Earth.
 */
export function equatorialBasis(lst: number, lat: number): number[] {
  const phi = lat * RAD;
  // local axes: east (1,0,0), up (0,1,0), north (0,0,-1)
  const P = [0, Math.sin(phi), -Math.cos(phi)]; // celestial pole
  const Q = [0, Math.cos(phi), Math.sin(phi)]; // where the meridian meets the equator, above the south
  const W = [-1, 0, 0]; // west point: hour angle +6 h
  const c = Math.cos(lst), s = Math.sin(lst);
  // equatorial x = cos(lst) a + sin(lst) b, y = sin(lst) a - cos(lst) b, z = c; with a = v.Q, b = v.W, c = v.P
  const X = [0, 1, 2].map((i) => c * Q[i] + s * W[i]);
  const Y = [0, 1, 2].map((i) => s * Q[i] - c * W[i]);
  return [...X, ...Y, ...P];
}

/** Hour of day (fractional) and day of year in a time zone. */
const clockFmt = new Map<string, Intl.DateTimeFormat>();
const offsetCache = new Map<string, number>();
/** The time zone's offset from UTC at `ms`, in ms. Offsets change only on the hour, so one lookup per hour. */
function tzOffset(ms: number, tz: string) {
  const key = `${tz}|${Math.floor(ms / 3600000)}`;
  let off = offsetCache.get(key);
  if (off === undefined) {
    let f = clockFmt.get(tz);
    if (!f) clockFmt.set(tz, (f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })));
    const parts = f.formatToParts(new Date(ms));
    const get = (t: string) => +(parts.find((p) => p.type === t)?.value ?? '0');
    off = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) - Math.floor(ms / 1000) * 1000;
    if (offsetCache.size > 64) offsetCache.clear();
    offsetCache.set(key, off);
  }
  return off;
}

export function localClock(ms: number, tz: string) {
  // the wall clock, as UTC fields of a shifted date (a formatter per call cost a few ms a frame)
  const t = new Date(ms + tzOffset(ms, tz));
  const y = t.getUTCFullYear(), mo = t.getUTCMonth() + 1, d = t.getUTCDate();
  const hour = t.getUTCHours() + t.getUTCMinutes() / 60 + (t.getUTCSeconds() + t.getUTCMilliseconds() / 1000) / 3600;
  const doy = Math.round((Date.UTC(y, mo - 1, d) - Date.UTC(y, 0, 0)) / DAY_MS);
  const wd = t.getUTCDay();
  return { hour, doy, month: mo, day: d, year: y, weekend: wd === 0 || wd === 6 };
}
