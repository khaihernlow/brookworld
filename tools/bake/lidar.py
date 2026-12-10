"""Reads airborne LiDAR for the campus bounds, from one of two surveys (config/campus.json "lidarSurvey"):

  "2024"  New York State's Long Island survey, flown 24 March to 16 April 2024 (QL2, leaf-off), distributed by
          USGS as 1.5 km LAZ tiles in UTM 18N / NAVD88. Current: it has the buildings put up since 2014.
  "2014"  USGS's post-Sandy Long Island survey (spring 2014), as Entwine Point Tiles on public S3.

Classes are normalised so the bake sees one scheme: 1 other surface, 2 ground, 3-5 vegetation, 6 building,
7 noise, 9 water. (The two surveys use 17 and 18 for different things: overlap in 2014, bridge deck and high
noise in 2024.)

The tiles are streamed: each one is downloaded, decoded and folded into the working rasters, then dropped, so the bake
needs no disk for points (about 0.7 GB for campus). Set BROOKWORLD_CACHE_LAZ=1 to keep the tiles for faster re-bakes.
"""
import io
import json
import os
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import laspy
import numpy as np
import requests

from geo import CFG, B, ll_to_merc, merc_to_local

CACHE = Path(os.environ.get("BROOKWORLD_CACHE", Path.home() / ".cache" / "brookworld")) / "lidar"
KEEP_LAZ = os.environ.get("BROOKWORLD_CACHE_LAZ") == "1"
BASE = CFG["lidar"]
S = requests.Session()
S.headers["User-Agent"] = "brookworld-bake/0.1"


def get(url, path=None, keep=True):
    if path and path.exists():
        return path.read_bytes()
    for attempt in range(4):
        try:
            r = S.get(url, timeout=120)
            r.raise_for_status()
            if path and keep:
                path.parent.mkdir(parents=True, exist_ok=True)
                tmp = path.with_suffix(".part")
                tmp.write_bytes(r.content)
                tmp.replace(path)
            return r.content
        except Exception as e:  # noqa: BLE001
            if attempt == 3:
                raise
            print(f"  retry {url}: {e}", file=sys.stderr)


def merc_bbox(pad=30.0):
    x0, y0 = ll_to_merc(B["south"], B["west"])
    x1, y1 = ll_to_merc(B["north"], B["east"])
    return x0 - pad, y0 - pad, x1 + pad, y1 + pad


def node_bounds(cube, key):
    d, x, y, z = map(int, key.split("-"))
    size = (cube[3] - cube[0]) / (1 << d)
    return cube[0] + x * size, cube[1] + y * size, cube[0] + (x + 1) * size, cube[1] + (y + 1) * size


def nodes(max_depth=99):
    meta = json.loads(get(f"{BASE}/ept.json", CACHE / "ept.json"))
    cube = meta["bounds"]
    bx0, by0, bx1, by1 = merc_bbox()
    out = []

    def walk(hkey):
        h = json.loads(get(f"{BASE}/ept-hierarchy/{hkey}.json", CACHE / "h" / f"{hkey}.json"))
        sub = []
        for key, count in h.items():
            if int(key.split("-")[0]) > max_depth:
                continue
            nx0, ny0, nx1, ny1 = node_bounds(cube, key)
            if nx1 < bx0 or nx0 > bx1 or ny1 < by0 or ny0 > by1:
                continue
            if count == -1:
                sub.append(key)
            elif count > 0:
                out.append((key, count))
        for k in sub:
            walk(k)

    walk("0-0-0-0")
    return out


# ------------------------------------------------------------------ 2014: Entwine Point Tiles
def _norm_2014(cls):
    c = cls.copy()
    c[(cls == 17)] = 1           # overlap, non-ground
    c[(cls == 18) | (cls == 10)] = 2  # overlap ground; ground set aside near breaklines
    return c


def _read(key):
    data = get(f"{BASE}/ept-data/{key}.laz", CACHE / "data" / f"{key}.laz", keep=KEEP_LAZ)
    las = laspy.read(io.BytesIO(data))
    bx0, by0, bx1, by1 = merc_bbox()
    X, Y = np.asarray(las.x), np.asarray(las.y)
    m = (X >= bx0) & (X <= bx1) & (Y >= by0) & (Y <= by1)
    x, z = merc_to_local(X[m], Y[m])
    return (x.astype(np.float32), z.astype(np.float32), np.asarray(las.z)[m].astype(np.float32),
            _norm_2014(np.asarray(las.classification)[m].astype(np.uint8)))


def stream_2014(fold, max_depth=99):
    ns = nodes(max_depth)
    print(f"lidar: {len(ns)} tiles, {sum(c for _, c in ns):,} points in their cubes", flush=True)
    n = 0
    with ThreadPoolExecutor(12) as ex:
        for i, p in enumerate(ex.map(_read, [k for k, _ in ns])):
            fold(*p)
            n += len(p[0])
            if i % 200 == 0:
                print(f"  {i}/{len(ns)} tiles", flush=True)
    print(f"lidar: {n:,} points inside the bounds", flush=True)
    return n


# ------------------------------------------------------------------ 2024: USGS-staged LAZ tiles
TILES_2024 = "https://rockyweb.usgs.gov/vdelivery/Datasets/Staged/Elevation/LPC/Projects/NY_LongIsland_A24/NY_LongIsland_1_A24/LAZ/USGS_LPC_NY_LongIsland_A24_u_{e:04d}{n:06d}.laz"
TILE = 1500


def _utm_to_local_fit():
    """A quadratic map from UTM 18N to the local frame, fitted on a grid over the bounds (error of millimetres:
    an affine fit leaves half a metre, from the projections' differing scale across 4 km)."""
    from rasterio.warp import transform
    from geo import ll_to_local
    lats = np.linspace(B["south"] - 0.002, B["north"] + 0.002, 7)
    lons = np.linspace(B["west"] - 0.002, B["east"] + 0.002, 7)
    LA, LO = np.meshgrid(lats, lons)
    E, N = transform("EPSG:4326", "EPSG:26918", LO.ravel().tolist(), LA.ravel().tolist())
    lx, lz = ll_to_local(LA.ravel(), LO.ravel())
    E, N = np.asarray(E), np.asarray(N)
    e0, n0 = E.mean(), N.mean()
    def design(e, n):
        de, dn = (np.asarray(e) - e0) / 1000, (np.asarray(n) - n0) / 1000
        return np.column_stack([de, dn, np.ones_like(de), de * de, dn * dn, de * dn])
    A = design(E, N)
    cx, *_ = np.linalg.lstsq(A, lx, rcond=None)
    cz, *_ = np.linalg.lstsq(A, lz, rcond=None)
    err = max(np.abs(A @ cx - lx).max(), np.abs(A @ cz - lz).max())
    # the tiles needed: the bounds themselves, not the padded fitting grid
    be, bn = transform("EPSG:4326", "EPSG:26918", [B["west"], B["east"], B["west"], B["east"]], [B["south"], B["south"], B["north"], B["north"]])
    return (lambda e, n: design(e, n) @ cx), (lambda e, n: design(e, n) @ cz), err, (min(be), max(be), min(bn), max(bn))


def _norm_2024(cls):
    c = cls.copy()
    c[cls == 17] = 1            # bridge deck: a surface
    c[(cls == 18) | (cls == 22)] = 7  # high noise; temporal exclusion
    c[(cls == 20) | (cls == 21)] = 2  # ignored ground; snow on ground
    return c


def stream_2024(fold):
    cx, cz, err, (e0, e1, n0, n1) = _utm_to_local_fit()
    print(f"lidar 2024: UTM fit error {err * 100:.2f} cm", flush=True)
    tiles = [(e, n) for e in range(int(e0 // TILE * TILE), int(e1) + 1, TILE) for n in range(int(n0 // TILE * TILE), int(n1) + 1, TILE)]
    print(f"lidar 2024: {len(tiles)} tiles", flush=True)
    total = 0

    def fetch(t):
        """Downloads a tile into the cache, resuming a partial download; the server throttles and drops."""
        import time
        name = f"u_{t[0] // 100:04d}{(t[1] - 4_000_000) // 10:06d}"
        url = TILES_2024.format(e=t[0] // 100, n=(t[1] - 4_000_000) // 10)
        path = CACHE / "2024" / f"{name}.laz"
        part = path.with_suffix(".part")
        if path.exists():
            return path.read_bytes()
        path.parent.mkdir(parents=True, exist_ok=True)
        for attempt in range(60):
            have = part.stat().st_size if part.exists() else 0
            try:
                with S.get(url, headers={"Range": f"bytes={have}-"} if have else {}, stream=True, timeout=120) as r:
                    if r.status_code == 404:
                        return None
                    if r.status_code == 416:  # already complete
                        part.replace(path)
                        return path.read_bytes()
                    if r.status_code == 429:
                        time.sleep(min(60, 5 * (attempt + 1)))
                        continue
                    r.raise_for_status()
                    total = int(r.headers.get("Content-Range", "/0").split("/")[-1] or 0) or int(r.headers.get("Content-Length", 0)) + have
                    with open(part, "ab" if r.status_code == 206 else "wb") as f:
                        for chunk in r.iter_content(1 << 20):
                            f.write(chunk)
                    if part.stat().st_size >= total > 0:
                        part.replace(path)
                        print(f"  downloaded {name} ({total / 1e6:.0f} MB)", flush=True)
                        return path.read_bytes()
            except requests.RequestException as e:
                print(f"  {name}: {type(e).__name__}, resuming at {(part.stat().st_size if part.exists() else 0) / 1e6:.0f} MB", flush=True)
                time.sleep(5)
        raise RuntimeError(f"could not download {url}")

    # three at a time: the server throttles each connection; tiles are cached (~100 MB each) so a re-bake is instant
    with ThreadPoolExecutor(3) as ex:
        for i, data in enumerate(ex.map(fetch, tiles)):
            if data is None:
                print(f"  tile {tiles[i]} missing", flush=True)
                continue
            las = laspy.read(io.BytesIO(data))
            del data
            keep = ~np.asarray(las.withheld, dtype=bool)
            E, N = np.asarray(las.x)[keep], np.asarray(las.y)[keep]
            x = cx(E, N).astype(np.float32)
            z = cz(E, N).astype(np.float32)
            y = np.asarray(las.z)[keep].astype(np.float32)
            c = _norm_2024(np.asarray(las.classification)[keep].astype(np.uint8))
            fold(x, z, y, c)
            total += len(x)
            print(f"  tile {i + 1}/{len(tiles)}: {len(x):,} points", flush=True)
            del las
    print(f"lidar 2024: {total:,} points", flush=True)
    return total


def stream(fold):
    """Calls fold(x, z, y, cls) for every batch of points, with classes normalised (see the top of this file)."""
    return stream_2024(fold) if CFG.get("lidarSurvey", "2024") == "2024" else stream_2014(fold)
