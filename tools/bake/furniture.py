"""Street furniture from OpenStreetMap: benches, bins, bicycle parking and shelters, boulders, artworks, signs,
and building entrances (doors).

    uv run python furniture.py

Light: one Overpass query, no LiDAR. Writes public/data/furniture.json, a list of
    {"k": kind, "x": metres east, "z": metres south, ...useful tags}
The page decides each object's look from its tags (and from photographs of campus); ground heights come from the
terrain it already has.
"""
import json

import requests

from geo import B, ROOT, ll_to_local
from osm import ENDPOINTS

QUERY = """
[out:json][timeout:90];
(
  node["amenity"~"^(bench|waste_basket|recycling|waste_disposal|bicycle_parking|shelter|drinking_water)$"]({bb});
  way["amenity"~"^(bicycle_parking|shelter)$"]({bb});
  node["leisure"="picnic_table"]({bb});
  node["tourism"~"^(information|artwork)$"]({bb});
  node["natural"="stone"]({bb});
  node["man_made"="flagpole"]({bb});
  node["entrance"]({bb});
);
out center tags;
"""
KEEP = ("material", "colour", "backrest", "covered", "bicycle_parking", "capacity", "shelter_type", "direction",
        "artwork_type", "information", "name", "recycling_type", "seats", "entrance", "door", "wheelchair")


def main():
    bb = f'{B["south"]},{B["west"]},{B["north"]},{B["east"]}'
    doc = None
    for url in ENDPOINTS:
        try:
            r = requests.post(url, data={"data": QUERY.replace("{bb}", bb)}, timeout=120, headers={"User-Agent": "brookworld-bake/0.1"})
            r.raise_for_status()
            doc = r.json()
            break
        except Exception as e:  # noqa: BLE001
            print(f"overpass {url}: {e}")
    if doc is None:
        raise SystemExit("no Overpass server answered")
    out = []
    for e in doc["elements"]:
        t = e.get("tags", {})
        lat, lon = (e["lat"], e["lon"]) if "lat" in e else (e["center"]["lat"], e["center"]["lon"])
        x, z = ll_to_local(lat, lon)
        kind = ("entrance" if "entrance" in t else None) or t.get("amenity") or t.get("leisure") or t.get("tourism") or t.get("natural") or t.get("man_made")
        rec = {"k": kind, "x": round(x, 2), "z": round(z, 2)}
        rec.update({k: t[k] for k in KEEP if k in t})
        out.append(rec)
    path = ROOT / "public" / "data" / "furniture.json"
    path.write_text(json.dumps(out, separators=(",", ":")), "utf-8")
    kinds = {}
    for o in out:
        kinds[o["k"]] = kinds.get(o["k"], 0) + 1
    print(f"{len(out)} objects -> {path}: {kinds}")


if __name__ == "__main__":
    main()
