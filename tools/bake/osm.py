"""OpenStreetMap features for the campus bounds, through the Overpass API, in the local frame.

Data (c) OpenStreetMap contributors, ODbL. The attribution is shown in the page.
"""
import json
import os
from pathlib import Path

import requests
from shapely.geometry import LineString, MultiPolygon, Polygon
from shapely.ops import linemerge, polygonize, unary_union

from geo import B, ll_to_local

CACHE = Path(os.environ.get("BROOKWORLD_CACHE", Path.home() / ".cache" / "brookworld")) / "osm"
ENDPOINTS = ["https://overpass-api.de/api/interpreter", "https://overpass.private.coffee/api/interpreter",
             "https://maps.mail.ru/osm/tools/overpass/api/interpreter", "https://overpass.kumi.systems/api/interpreter"]

QUERY = """
[out:json][timeout:180];
(
  way["building"]({bb}); relation["building"]({bb});
  way["building:part"]({bb}); relation["building:part"]({bb});
  way["highway"]({bb});
  way["railway"]({bb});
  way["landuse"]({bb}); relation["landuse"]({bb});
  way["natural"]({bb}); relation["natural"]({bb});
  way["leisure"]({bb}); relation["leisure"]({bb});
  way["amenity"]({bb}); relation["amenity"]({bb});
  way["water"]({bb}); relation["water"]({bb});
  way["waterway"]({bb});
  way["area:highway"]({bb});
  way["man_made"]({bb});
  way["barrier"]({bb});
  node["natural"="tree"]({bb});
  node["highway"="street_lamp"]({bb});
);
out geom qt;
"""


def fetch(refresh=False):
    path = CACHE / "campus.json"
    if path.exists() and not refresh:
        return json.loads(path.read_text("utf-8"))
    bb = f'{B["south"]},{B["west"]},{B["north"]},{B["east"]}'
    last = None
    for url in ENDPOINTS:
        try:
            r = requests.post(url, data={"data": QUERY.replace("{bb}", bb)}, timeout=300,
                              headers={"User-Agent": "brookworld-bake/0.1"})
            r.raise_for_status()
            doc = r.json()  # Overpass reports some failures as an HTML page with status 200
            if not doc.get("elements"):
                raise ValueError(f"no elements ({doc.get('remark', '')})")
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(r.text, "utf-8")
            return doc
        except Exception as e:  # noqa: BLE001
            last = e
            print(f"overpass {url} failed: {e}")
    raise last


def _line(geom):
    return [ll_to_local(p["lat"], p["lon"]) for p in geom]


def _relation_polygon(rel):
    outers, inners = [], []
    for m in rel.get("members", []):
        if m["type"] != "way" or "geometry" not in m:
            continue
        (inners if m.get("role") == "inner" else outers).append(LineString(_line(m["geometry"])))
    if not outers:
        return None
    po = list(polygonize(linemerge(outers)))
    pi = list(polygonize(linemerge(inners))) if inners else []
    if not po:
        return None
    shape = unary_union(po)
    if pi:
        shape = shape.difference(unary_union(pi))
    return shape if not shape.is_empty else None


def features(data):
    """Splits elements into (polygons, lines, points), each a list of (tags, geometry)."""
    polys, lines, points = [], [], []
    for e in data["elements"]:
        tags = e.get("tags", {})
        if e["type"] == "node":
            points.append((tags, ll_to_local(e["lat"], e["lon"])))
        elif e["type"] == "way" and "geometry" in e:
            pts = _line(e["geometry"])
            closed = len(pts) >= 4 and e["geometry"][0] == e["geometry"][-1]
            is_area = closed and (
                "building" in tags or "building:part" in tags or "landuse" in tags or "leisure" in tags
                or "area:highway" in tags or tags.get("area") == "yes"
                or ("natural" in tags and tags["natural"] not in ("tree_row", "coastline", "cliff"))
                or ("amenity" in tags) or ("water" in tags) or tags.get("man_made") in ("bridge", "pier")
                or (tags.get("highway") == "pedestrian" and tags.get("area") == "yes"))
            if is_area:
                p = Polygon(pts)
                if not p.is_valid:
                    p = p.buffer(0)
                if not p.is_empty:
                    polys.append((tags, p, e["id"]))
            if not is_area or "highway" in tags and tags.get("area") != "yes" or "barrier" in tags:
                if len(pts) >= 2 and ("highway" in tags or "railway" in tags or "waterway" in tags or "barrier" in tags):
                    lines.append((tags, LineString(pts), e["id"]))
        elif e["type"] == "relation" and tags.get("type") in ("multipolygon", "building"):
            shape = _relation_polygon(e)
            if shape is not None:
                if not shape.is_valid:
                    shape = shape.buffer(0)
                polys.append((tags, shape, -e["id"]))
    return polys, lines, points


def as_polygons(shape):
    if isinstance(shape, Polygon):
        return [shape]
    if isinstance(shape, MultiPolygon):
        return list(shape.geoms)
    return [g for g in getattr(shape, "geoms", []) if isinstance(g, Polygon)]
