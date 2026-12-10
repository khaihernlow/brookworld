import campus from '../config/campus.json';

/** The local frame, shared with tools/bake/geo.py: x metres east of the centre, z metres south, y metres above sea level. */
export const CENTER = campus.center;
export const TZ = campus.tz;
const R = 6378137;
export const M_PER_DEG_LAT = (Math.PI / 180) * R;
export const M_PER_DEG_LON = M_PER_DEG_LAT * Math.cos((CENTER.lat * Math.PI) / 180);

export function toLocal(lat: number, lon: number): [number, number] {
  return [(lon - CENTER.lon) * M_PER_DEG_LON, -(lat - CENTER.lat) * M_PER_DEG_LAT];
}

export function toLatLon(x: number, z: number): [number, number] {
  return [CENTER.lat - z / M_PER_DEG_LAT, CENTER.lon + x / M_PER_DEG_LON];
}

export { campus };
