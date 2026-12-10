"""BrookWorld bake: OpenStreetMap + USGS LiDAR -> public/data/.

    uv run python bake.py            (uses cached downloads when present)
    uv run python bake.py --refresh  (fetches OpenStreetMap again)

Outputs
  campus.json   buildings, ground areas, lines (roads, paths, rail, water), lamps, in the local frame (see geo.py)
  terrain.bwz   bare-earth elevation grid: centimetres above `base`, row-major (rows go south), each value as the
                difference from its left neighbour (the first column: from the row above), as int16 split into a
                low-byte plane then a high-byte plane, gzipped. Smooth ground makes small differences: 0.75 MB.
  trees.bin     one record per tree, found as local maxima of the LiDAR canopy height model
"""
import gzip
import json
import math
import struct
import sys
import time
from pathlib import Path

import numpy as np
from rasterio import features
from rasterio.transform import Affine
from scipy import ndimage
from shapely.geometry import LineString, Polygon, shape as to_shape

import lidar
import osm
from geo import CFG, ROOT, local_extent

OUT = ROOT / "public" / "data"
RES = 1.0          # metres per cell of the working rasters
TERRAIN_RES = 4.0  # metres per cell of the published terrain (the finest mesh the page draws)
T0 = time.time()
RASTER_INFO = {}


def log(msg):
    print(f"[{time.time() - T0:6.1f}s] {msg}", flush=True)


# ---------------------------------------------------------------- rasters
X0, X1, Z0, Z1 = local_extent()
NX = int(math.ceil((X1 - X0) / RES))
NZ = int(math.ceil((Z1 - Z0) / RES))
AFF = Affine(RES, 0, X0, 0, RES, Z0)


def grid_index(x, z, res=RES):
    c = np.floor((x - X0) / res).astype(np.int64)
    r = np.floor((z - Z0) / res).astype(np.int64)
    nx, nz = int(math.ceil((X1 - X0) / res)), int(math.ceil((Z1 - Z0) / res))
    ok = (c >= 0) & (c < nx) & (r >= 0) & (r < nz)
    return r * nx + c, ok, (nz, nx)


def fill_nearest(g):
    hole = np.isnan(g)
    if not hole.any():
        return g
    _, (ri, ci) = ndimage.distance_transform_edt(hole, return_indices=True)
    return g[ri, ci]


def sample(g, x, z, res=RES):
    """Bilinear sample of a raster aligned at (X0, Z0) with cell centres at +res/2."""
    fx = np.clip((np.asarray(x) - X0) / res - 0.5, 0, g.shape[1] - 1.001)
    fz = np.clip((np.asarray(z) - Z0) / res - 0.5, 0, g.shape[0] - 1.001)
    c, r = np.floor(fx).astype(int), np.floor(fz).astype(int)
    tx, tz = fx - c, fz - r
    return (g[r, c] * (1 - tx) * (1 - tz) + g[r, c + 1] * tx * (1 - tz)
            + g[r + 1, c] * (1 - tx) * tz + g[r + 1, c + 1] * tx * tz)


def build_rasters():
    """Streams the point cloud into: ground minimum, surface maximum, canopy maximum, and return counts per cell."""
    n = NX * NZ
    gmin = np.full(n, np.inf, np.float32)
    smax = np.full(n, -np.inf, np.float32)
    vmax = np.full(n, -np.inf, np.float32)   # vegetation classes 3-5
    omax = np.full(n, -np.inf, np.float32)   # unclassified (class 1), used for canopy if the survey has no vegetation class
    allc = np.zeros(n, np.int32)
    hic = np.zeros(n, np.int32)              # non-ground returns: dense (evergreen, or leaf-on) crowns stop the beam
    classes = np.zeros(256, np.int64)

    def fold(x, z, y, cls):
        idx, ok, _ = grid_index(x, z, RES)
        idx, y, cls = idx[ok], y[ok], cls[ok]
        classes[:] += np.bincount(cls, minlength=256)
        # classes arrive normalised (lidar.py): 2 ground, 9 water, 7 noise, 3-5 vegetation, 1 and 6 other surfaces
        noise = cls == 7
        ground = (cls == 2) | (cls == 9)
        keep = ~noise
        np.minimum.at(gmin, idx[ground], y[ground])
        np.maximum.at(smax, idx[keep], y[keep])
        v = (cls >= 3) & (cls <= 5)
        np.maximum.at(vmax, idx[v], y[v])
        o = cls == 1
        np.maximum.at(omax, idx[o], y[o])
        allc[:] += np.bincount(idx[keep], minlength=n)
        hic[:] += np.bincount(idx[keep & ~ground], minlength=n)

    lidar.stream(fold)
    log("lidar classes: " + str({c: int(k) for c, k in enumerate(classes) if k}))
    shp = (NZ, NX)
    dtm = np.where(np.isinf(gmin), np.nan, gmin).reshape(shp)
    dtm = fill_nearest(dtm)
    dtm = ndimage.median_filter(dtm, size=3)
    dtm = ndimage.gaussian_filter(dtm, 1.0)
    dsm = smax.reshape(shp)
    dsm = np.where(np.isinf(dsm), dtm, dsm)
    ndsm = np.maximum(dsm - dtm, 0)
    has_veg = classes[3:6].sum() > 0.01 * classes.sum()
    veg = (vmax if has_veg else omax).reshape(shp)
    chm = np.where(np.isinf(veg), 0, np.maximum(veg - dtm, 0))
    log(f"rasters {NX}x{NZ} at {RES} m; canopy from {'vegetation classes' if has_veg else 'unclassified returns'}")
    RASTER_INFO["has_veg"] = bool(has_veg)
    return (dtm.astype(np.float32), dsm.astype(np.float32), ndsm.astype(np.float32), chm.astype(np.float32),
            allc.reshape(shp), hic.reshape(shp))


# ---------------------------------------------------------------- buildings
LEVEL_H = 3.4
DEFAULT_LEVELS = {
    "house": 2, "detached": 2, "residential": 2, "garage": 1, "garages": 1, "shed": 1, "carport": 1,
    "apartments": 4, "dormitory": 4, "university": 4, "school": 3, "college": 4, "hospital": 6,
    "commercial": 2, "retail": 1, "industrial": 2, "warehouse": 2, "service": 1, "parking": 3,
    "church": 2, "stadium": 3, "greenhouse": 1, "barn": 2, "public": 3,
}
PITCH_KINDS = {"house", "detached", "garage", "shed", "barn", "residential", "semidetached_house", "church", "yes", "apartments"}


def fallback_height(tags, kind, area):
    if "height" in tags:
        try:
            return float(str(tags["height"]).split()[0])
        except ValueError:
            pass
    if "building:levels" in tags:
        try:
            return float(tags["building:levels"]) * LEVEL_H + 1.0
        except ValueError:
            pass
    lv = DEFAULT_LEVELS.get(kind, 2 if area < 400 else 3)
    return lv * LEVEL_H + 0.8


def ring(coords):
    pts = list(coords)[:-1]
    return [round(v, 2) for p in pts for v in p]


def tiers(h, cells_mask):
    """Splits a footprint's height cells into up to three tiers by 1-D k-means; returns sorted tier heights and labels."""
    v = h[cells_mask]
    best = (np.array([np.percentile(v, 80)]), np.zeros(v.size, int))
    if v.size < 400 or np.percentile(v, 95) - np.percentile(v, 15) < 5:
        return best
    prev_err = np.var(v) * v.size
    for k in (2, 3):
        cent = np.percentile(v, np.linspace(15, 92, k))
        for _ in range(20):
            lab = np.argmin(np.abs(v[:, None] - cent[None, :]), axis=1)
            cent = np.array([np.median(v[lab == j]) if (lab == j).any() else cent[j] for j in range(k)])
        err = sum(((v[lab == j] - cent[j]) ** 2).sum() for j in range(k))
        gaps = np.diff(np.sort(cent))
        if err > 0.55 * prev_err or (gaps < 4).any() or min((lab == j).sum() for j in range(k)) < 150:
            break
        best, prev_err = (cent, lab), err
    order = np.argsort(best[0])
    remap = np.empty_like(order)
    remap[order] = np.arange(order.size)
    cent, lab = best[0][order], remap[best[1]]
    # a low tier over less than half the footprint is plaza, courtyard or a sunken entrance read as roof
    while cent.size > 1 and cent[0] < 3.5 and (lab == 0).mean() < 0.5:
        cent, lab = cent[1:], np.maximum(lab - 1, 0)
    return cent, lab


def bake_buildings(polys, dtm, dsm, ndsm, photo=None):
    # building:part outlines are skipped: the LiDAR tiers below give every building its stepped form
    blds = [(t, g, i) for t, g, i in polys if "building" in t and t["building"] not in ("no", "construction")]
    log(f"buildings: {len(blds)} footprints")
    label = np.zeros((NZ, NX), np.int32)
    geoms = []
    for k, (t, g, i) in enumerate(blds):
        for p in osm.as_polygons(g):
            if p.area > 4:
                geoms.append((p, k + 1))
    label = features.rasterize(geoms, out_shape=(NZ, NX), transform=AFF, fill=0, dtype="int32", all_touched=False)
    inner = features.rasterize([(g.buffer(-1.0), v) for g, v in geoms if not g.buffer(-1.0).is_empty],
                               out_shape=(NZ, NX), transform=AFF, fill=0, dtype="int32")
    slices = ndimage.find_objects(inner)
    out, stats = [], {"lidar": 0, "fallback": 0, "tiered": 0, "pitched": 0}
    for k, (tags, g, osm_id) in enumerate(blds):
        kind = tags.get("building") or tags.get("building:part") or "yes"
        if kind in ("roof", "carport") and "min_height" not in tags:
            pass
        polys_ = [p for p in osm.as_polygons(g) if p.area > 4]
        if not polys_:
            continue
        area = sum(p.area for p in polys_)
        sl = slices[k] if k < len(slices) else None
        ground_pts = np.concatenate([np.asarray(p.exterior.coords) for p in polys_])
        gz = sample(dtm, ground_pts[:, 0], ground_pts[:, 1])
        base, ground = float(gz.min()), float(np.median(gz))
        rec = {"id": osm_id, "k": kind}
        if tags.get("name"):
            rec["n"] = tags["name"]
        for key in ("building:levels", "building:colour", "building:material", "roof:shape", "roof:colour", "min_height", "amenity"):
            if key in tags:
                rec[key.split(":")[-1] if key != "roof:colour" else "roofColour"] = tags[key]
        h_fallback = fallback_height(tags, kind, area)
        parts = None
        if sl is not None:
            m = inner[sl] == k + 1
            hs = ndsm[sl][m]
            cover = (hs > 2.0).mean() if hs.size else 0
        else:
            hs, cover = np.array([]), 0
        if hs.size >= 6 and cover > 0.6:
            stats["lidar"] += 1
            tops = dsm[sl]
            cent, lab = tiers(ndsm[sl], m)
            hroof = float(np.percentile(hs, 85))
            if cent.size > 1:
                stats["tiered"] += 1
                hroof = float(cent[0])
                parts = []
                sub = np.zeros(m.shape, np.uint8)
                sub[m] = lab + 1
                for j in range(1, cent.size):
                    mk = ndimage.binary_opening(sub >= j + 1, iterations=2)
                    mk = ndimage.binary_closing(mk, iterations=2)
                    r0, c0 = sl[0].start, sl[1].start
                    aff = AFF * Affine.translation(c0, r0)
                    for geom, val in features.shapes(mk.astype(np.uint8), mask=mk, transform=aff):
                        pg = to_shape(geom).buffer(1.0, join_style=2).simplify(1.2)
                        pg = pg.intersection(g)
                        for pp in osm.as_polygons(pg):
                            if pp.area >= 60:
                                parts.append({"r": ring(pp.exterior.coords), "y": round(ground + float(cent[j]), 2)})
                if not parts:
                    parts, hroof = None, float(np.percentile(hs, 85))
            rec["y"] = round(ground + max(hroof, 2.5), 2)
            # pitched roofs: small footprints whose top spreads more than a metre from eave to ridge
            spread = float(np.percentile(hs, 95) - np.percentile(hs, 25))
            if kind in PITCH_KINDS and area < 450 and spread > 1.3 and parts is None and "roof:shape" not in tags:
                eave = float(np.percentile(hs, 20))
                ridge = float(np.percentile(hs, 97))
                if ridge - eave > 1.0 and eave > 2.2:
                    stats["pitched"] += 1
                    rec["roof"] = "gabled"
                    rec["eave"] = round(ground + eave, 2)
                    rec["y"] = round(ground + ridge, 2)
        else:
            stats["fallback"] += 1
            rec["y"] = round(ground + h_fallback, 2)
            rec["est"] = 1
            if kind in ("house", "detached", "garage", "shed", "residential") and area < 450:
                rec["roof"] = "gabled"
                rec["eave"] = round(ground + h_fallback - 2.2, 2)
        if "roof:shape" in tags and tags["roof:shape"] in ("gabled", "hipped", "pyramidal", "dome", "skillion"):
            rec["roof"] = tags["roof:shape"]
            rec.setdefault("eave", round(rec["y"] - 2.5, 2))
        # the roof's colour from the aerial photograph: the median over the footprint, 1 m in from the walls
        if photo is not None and sl is not None:
            px = photo[sl][inner[sl] == k + 1]
            if len(px) >= 8:
                rec["rc"] = "#%02x%02x%02x" % tuple(int(v) for v in np.median(px, axis=0))
        rec["g"] = round(base - 0.4, 2)
        rec["r"] = [ring(p.exterior.coords) for p in polys_]
        holes = [[ring(h.coords) for h in p.interiors if Polygon(h).area > 6] for p in polys_]
        if any(holes):
            rec["h"] = holes
        if parts:
            rec["parts"] = parts
        out.append(rec)
    log(f"buildings: {stats}")
    return out, label


# ---------------------------------------------------------------- trees
def bake_trees(chm, allc, hic, label):
    bld = ndimage.binary_dilation(label > 0, iterations=2)
    c = np.where(bld, 0, chm)
    c = ndimage.gaussian_filter(c, 0.8)
    peak = ndimage.maximum_filter(c, size=5)
    mask = (c == peak) & (c > 4.0)
    r, col = np.nonzero(mask)
    h = c[r, col]
    # thin peaks that sit too close for their height (one crown read as two)
    order = np.argsort(-h)
    r, col, h = r[order], col[order], h[order]
    taken = np.zeros_like(mask)
    keep = []
    for i in range(len(h)):
        rad = int(max(1, min(4, h[i] * 0.09)))
        rr, cc = r[i], col[i]
        if taken[max(0, rr - rad):rr + rad + 1, max(0, cc - rad):cc + rad + 1].any():
            continue
        taken[rr, cc] = True
        keep.append(i)
    r, col, h = r[keep], col[keep], h[keep]
    dens_all = ndimage.uniform_filter(allc.astype(np.float32), 5)
    dens_hi = ndimage.uniform_filter(hic.astype(np.float32), 5)
    dens = np.clip(dens_hi[r, col] / np.maximum(dens_all[r, col], 1e-3), 0, 1)
    # crown radius from the canopy itself: how far the height stays above 60 % of the top, in 8 directions
    rad = np.zeros(len(h), np.float32)
    for dr, dc in ((0, 1), (1, 0), (0, -1), (-1, 0), (1, 1), (1, -1), (-1, 1), (-1, -1)):
        step = math.hypot(dr, dc)
        d = np.zeros(len(h), np.float32)
        alive = np.ones(len(h), bool)
        for s in range(1, 9):
            rr = np.clip(r + dr * s, 0, NZ - 1)
            cc = np.clip(col + dc * s, 0, NX - 1)
            alive &= c[rr, cc] > h * 0.6
            d += alive * step
        rad += d / 8
    rad = np.clip(rad + 0.6, 1.2, 9.0)
    x = X0 + (col + 0.5) * RES
    z = Z0 + (r + 0.5) * RES
    log(f"trees: {len(h):,} crowns")
    buf = bytearray()
    for i in range(len(h)):
        buf += struct.pack("<hhBBB", int(round(x[i] * 10)), int(round(z[i] * 10)),
                           min(255, int(round(h[i] * 4))), min(255, int(round(rad[i] * 10))), int(dens[i] * 255))
    return bytes(buf), len(h)


# ---------------------------------------------------------------- ground and lines
ROAD_W = {
    "motorway": 11, "trunk": 10, "primary": 9, "secondary": 8, "tertiary": 7, "unclassified": 6, "residential": 6,
    "living_street": 5, "service": 4.5, "motorway_link": 5, "trunk_link": 5, "primary_link": 5, "secondary_link": 5,
    "tertiary_link": 5, "busway": 6, "track": 3, "footway": 2.4, "pedestrian": 4, "path": 1.8, "cycleway": 2.2,
    "bridleway": 2, "steps": 2.4, "corridor": 2.0, "construction": 5,
}


def area_kind(t):
    if t.get("amenity") == "parking" or t.get("parking") or t.get("landuse") == "garages":
        return "parking"
    if t.get("natural") == "water" or "water" in t or t.get("landuse") in ("reservoir", "basin"):
        return "water"
    if t.get("natural") == "wetland":
        return "wetland"
    if t.get("leisure") == "track":
        return "track"
    if t.get("leisure") == "pitch":
        s = t.get("surface", "")
        if s in ("artificial_turf", "grass", ""):
            return "turf" if s == "artificial_turf" else "pitch"
        if s in ("asphalt", "concrete", "acrylic", "hard", "tartan", "clay"):
            return "court"
        return "pitch"
    if t.get("natural") in ("wood", "scrub", "heath") or t.get("landuse") in ("forest",):
        return "wood"
    if t.get("natural") in ("sand", "beach", "bare_rock"):
        return "sand"
    if t.get("landuse") in ("grass", "meadow", "recreation_ground", "village_green", "cemetery", "orchard") or \
            t.get("leisure") in ("park", "garden", "golf_course", "dog_park", "common") or t.get("natural") == "grassland":
        return "grass"
    if t.get("highway") == "pedestrian" or "area:highway" in t or t.get("place") == "square" or t.get("amenity") in ("bicycle_parking",):
        return "plaza"
    if t.get("landuse") in ("construction", "brownfield"):
        return "construction"
    if t.get("leisure") == "stadium":
        return None
    if t.get("landuse") in ("residential", "commercial", "retail", "education", "institutional", "industrial", "railway", "religious"):
        return "lot_" + t["landuse"]
    if t.get("amenity") in ("university", "school", "college", "hospital"):
        return "lot_education"
    return None


def bake_ground(polys, lines, points, dtm):
    areas = []
    for t, g, i in polys:
        if "building" in t or "building:part" in t:
            continue
        k = area_kind(t)
        if not k:
            continue
        for p in osm.as_polygons(g.simplify(0.3)):
            if p.area < 8:
                continue
            a = {"k": k, "r": ring(p.exterior.coords)}
            hs = [ring(h.coords) for h in p.interiors if Polygon(h).area > 8]
            if hs:
                a["h"] = hs
            if k == "water":
                a["y"] = round(float(np.percentile(sample(dtm, *np.asarray(p.exterior.coords).T), 10)), 2)
            if t.get("name"):
                a["n"] = t["name"]
            areas.append(a)
    out_lines = []
    for t, g, i in lines:
        hw, rw = t.get("highway"), t.get("railway")
        if hw:
            if hw in ("proposed", "abandoned", "platform", "elevator", "bus_stop", "raceway"):
                continue
            w = ROAD_W.get(hw, 4)
            if hw == "service" and t.get("service") == "parking_aisle":
                w = 5.5
            if hw == "service" and t.get("service") in ("driveway", "alley"):
                w = 3.2
            if "lanes" in t:
                try:
                    w = max(w, float(t["lanes"]) * 3.3)
                except ValueError:
                    pass
            if "width" in t:
                try:
                    w = float(str(t["width"]).split()[0])
                except ValueError:
                    pass
            k = "foot" if hw in ("footway", "path", "pedestrian", "steps", "cycleway", "bridleway", "corridor") else "road"
            if hw == "track":
                k = "track"
            if t.get("indoor") == "yes" or hw == "corridor" or t.get("tunnel") in ("yes", "building_passage") and k == "foot":
                continue
            rec = {"k": k, "c": hw, "w": round(w, 1), "p": ring(list(g.coords) + [g.coords[-1]])}
            if t.get("surface"):
                rec["s"] = t["surface"]
            if t.get("bridge") == "yes":
                rec["bridge"] = 1
            if t.get("tunnel") == "yes":
                rec["tunnel"] = 1
            if t.get("layer"):
                rec["layer"] = t["layer"]
            if t.get("name"):
                rec["n"] = t["name"]
            if t.get("oneway") == "yes":
                rec["oneway"] = 1
            if hw in ("footway",) and t.get("footway") == "crossing":
                rec["crossing"] = 1
            out_lines.append(rec)
        elif rw in ("rail", "light_rail", "platform"):
            if rw == "platform":
                continue
            out_lines.append({"k": "rail", "c": rw, "w": 4.0, "p": ring(list(g.coords) + [g.coords[-1]]),
                              **({"bridge": 1} if t.get("bridge") == "yes" else {})})
        elif t.get("waterway") in ("stream", "river", "ditch", "drain", "canal"):
            out_lines.append({"k": "stream", "c": t["waterway"], "w": 2.0 if t["waterway"] != "river" else 8.0,
                              "p": ring(list(g.coords) + [g.coords[-1]])})
        elif t.get("barrier") in ("fence", "wall", "hedge", "retaining_wall", "guard_rail"):
            out_lines.append({"k": "barrier", "c": t["barrier"], "w": 0.3, "p": ring(list(g.coords) + [g.coords[-1]])})
    # platforms (areas) from railway=platform / public_transport=platform polygons
    for t, g, i in polys:
        if t.get("railway") == "platform" or (t.get("public_transport") == "platform" and t.get("train") == "yes"):
            for p in osm.as_polygons(g):
                areas.append({"k": "platform", "r": ring(p.exterior.coords)})
    lamps = [[round(p[0], 1), round(p[1], 1)] for t, p in points if t.get("highway") == "street_lamp"]
    osm_trees = [[round(p[0], 1), round(p[1], 1)] for t, p in points if t.get("natural") == "tree"]
    log(f"ground: {len(areas)} areas, {len(out_lines)} lines, {len(lamps)} lamps, {len(osm_trees)} mapped trees")
    return areas, out_lines, lamps, osm_trees


def write_terrain(dtm):
    f = int(TERRAIN_RES / RES)
    nz, nx = dtm.shape[0] // f, dtm.shape[1] // f
    t = dtm[:nz * f, :nx * f].reshape(nz, f, nx, f).mean(axis=(1, 3))
    base = math.floor(float(t.min())) - 1
    q = np.clip(np.round((t - base) * 100), 0, 65535).astype(np.int32)
    d = np.diff(q, axis=1, prepend=0)
    d[1:, 0] = q[1:, 0] - q[:-1, 0]
    planes = (d & 0xFF).astype(np.uint8).tobytes() + ((d >> 8) & 0xFF).astype(np.uint8).tobytes()
    (OUT / "terrain.bwz").write_bytes(gzip.compress(planes, 9))
    old = OUT / "terrain.bin"
    if old.exists():
        old.unlink()
    log(f"terrain: {nx}x{nz} at {TERRAIN_RES} m, {t.min():.1f}..{t.max():.1f} m")
    return {"nx": nx, "nz": nz, "res": TERRAIN_RES, "x0": round(X0, 3), "z0": round(Z0, 3), "base": base, "scale": 0.01,
            "enc": "delta-planes-gzip"}


def main():
    refresh = "--refresh" in sys.argv
    OUT.mkdir(parents=True, exist_ok=True)
    survey = CFG.get("lidarSurvey", "2024")
    cached = lidar.CACHE / f"rasters_{survey}.npz"
    if cached.exists() and "--relidar" not in sys.argv:
        r = np.load(cached)
        dtm, dsm, chm, allc, hic = (r[k] for k in ("dtm", "dsm", "chm", "allc", "hic"))
        ndsm = np.maximum(dsm - dtm, 0)
        log("lidar: rasters from cache (--relidar to stream again)")
    else:
        dtm, dsm, ndsm, chm, allc, hic = build_rasters()
        np.savez_compressed(cached, dtm=dtm, dsm=dsm, chm=chm, allc=allc.astype(np.uint16), hic=hic.astype(np.uint16))
        log(f"lidar: rasters cached ({cached.stat().st_size / 1e6:.0f} MB)")
    log("osm: fetching")
    data = osm.fetch(refresh)
    polys, lines, points = osm.features(data)
    log(f"osm: {len(polys)} polygons, {len(lines)} lines, {len(points)} points")
    try:
        import imagery
        photo = imagery.on_grid(X0, Z0, NX, NZ, RES)
        log(f"imagery: {imagery.SOURCE}")
    except Exception as e:  # noqa: BLE001 (roof colours are a refinement; bake without them)
        photo = None
        log(f"imagery: unavailable ({e}); roofs keep their default colours")
    buildings, label = bake_buildings(polys, dtm, dsm, ndsm, photo)
    log(f"buildings: {sum(1 for b in buildings if 'rc' in b)} roof colours from the photo")
    tree_bytes, ntrees = bake_trees(chm, allc, hic, label)
    (OUT / "trees.bin").write_bytes(tree_bytes)
    areas, out_lines, lamps, osm_trees = bake_ground(polys, lines, points, dtm)
    terrain = write_terrain(dtm)
    doc = {
        "v": 1,
        "campus": CFG["id"],
        "baked": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "lidarSurvey": survey,
        "extent": [round(X0, 2), round(X1, 2), round(Z0, 2), round(Z1, 2)],
        "terrain": terrain,
        "trees": {"count": ntrees, "stride": 7},
        "buildings": buildings,
        "areas": areas,
        "lines": out_lines,
        "lamps": lamps,
        "mappedTrees": osm_trees,
        "sources": [
            "Map data (c) OpenStreetMap contributors, ODbL",
            "Elevation, building heights and trees: " + ("New York State / USGS 3DEP Long Island LiDAR, spring 2024" if survey == "2024" else "USGS 3DEP Long Island LiDAR 2014") + " (public domain)",
        ],
    }
    (OUT / "campus.json").write_text(json.dumps(doc, separators=(",", ":"), ensure_ascii=False), "utf-8")
    log(f"wrote {OUT / 'campus.json'} ({(OUT / 'campus.json').stat().st_size / 1e6:.1f} MB)")


if __name__ == "__main__":
    main()
