"""Local frame shared with the browser (src/geo.ts).

x = metres east of the campus centre, z = metres south of it, y = up (metres above sea level, NAVD88).
An equirectangular projection about the centre is exact to a few centimetres over a 4 km campus.
"""
import json
import math
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CFG = json.loads((ROOT / "config" / "campus.json").read_text())
LAT0 = CFG["center"]["lat"]
LON0 = CFG["center"]["lon"]
B = CFG["bounds"]

R_EARTH = 6378137.0
M_PER_DEG_LAT = math.pi / 180 * R_EARTH
M_PER_DEG_LON = M_PER_DEG_LAT * math.cos(math.radians(LAT0))


def ll_to_local(lat, lon):
    return (lon - LON0) * M_PER_DEG_LON, -(lat - LAT0) * M_PER_DEG_LAT


def merc_to_ll(x, y):
    import numpy as np
    lon = np.degrees(x / R_EARTH)
    lat = np.degrees(np.arctan(np.sinh(y / R_EARTH)))
    return lat, lon


def ll_to_merc(lat, lon):
    x = math.radians(lon) * R_EARTH
    y = R_EARTH * math.log(math.tan(math.pi / 4 + math.radians(lat) / 2))
    return x, y


def merc_to_local(x, y):
    lat, lon = merc_to_ll(x, y)
    return (lon - LON0) * M_PER_DEG_LON, -(lat - LAT0) * M_PER_DEG_LAT


def local_extent():
    """(xmin, xmax, zmin, zmax) of the bounds in the local frame."""
    x0, z1 = ll_to_local(B["south"], B["west"])
    x1, z0 = ll_to_local(B["north"], B["east"])
    return x0, x1, z0, z1
