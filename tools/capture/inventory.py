"""Inventory of a capture folder: resolution, time, GPS, sharpness, exposure for every photo.

    uv run --project tools/bake python tools/capture/inventory.py C:/Users/you/BrookWorld-captures/roth-pond

Writes <folder>/_inventory.json and prints a summary. Sharpness is the variance of the Laplacian on a 1000 px
greyscale copy (higher is sharper); a photo well below the folder's median is flagged as blurred.
"""
import json
import statistics
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
from PIL import ExifTags, Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bake"))
from geo import ll_to_local  # noqa: E402

GPS_TAG = next(k for k, v in ExifTags.TAGS.items() if v == "GPSInfo")


def _dms(v, ref):
    d = float(v[0]) + float(v[1]) / 60 + float(v[2]) / 3600
    return -d if ref in ("S", "W") else d


def one(path: Path):
    im = Image.open(path)
    exif = im.getexif()
    info = {"file": path.name, "w": im.width, "h": im.height}
    ex = exif.get_ifd(0x8769)  # Exif sub-IFD
    info["time"] = ex.get(36867) or exif.get(306)
    info["focal_mm"] = float(ex[37386]) if 37386 in ex else None
    info["focal35"] = ex.get(41989)
    info["iso"] = ex.get(34855)
    info["exposure_s"] = float(ex[33434]) if 33434 in ex else None
    gps = exif.get_ifd(GPS_TAG)
    if gps and 2 in gps and 4 in gps:
        lat, lon = _dms(gps[2], gps.get(1, "N")), _dms(gps[4], gps.get(3, "E"))
        x, z = ll_to_local(lat, lon)
        info.update(lat=round(lat, 7), lon=round(lon, 7), x=round(x, 1), z=round(z, 1))
        if 6 in gps:
            info["alt"] = round(float(gps[6]), 1)
    # sharpness and exposure on a small greyscale copy
    g = im.convert("L")
    g.thumbnail((1000, 1000))
    a = np.asarray(g, dtype=np.float32)
    lap = a[1:-1, 1:-1] * -4 + a[:-2, 1:-1] + a[2:, 1:-1] + a[1:-1, :-2] + a[1:-1, 2:]
    info["sharp"] = round(float(lap.var()), 1)
    info["mean"] = round(float(a.mean()), 1)
    info["clipped"] = round(float(((a > 250) | (a < 5)).mean()), 3)
    return info


def main(folder: str):
    d = Path(folder)
    files = sorted(p for p in d.iterdir() if p.suffix.lower() in (".jpg", ".jpeg", ".png", ".dng"))
    with ThreadPoolExecutor(8) as ex:
        rows = list(ex.map(one, files))
    med = statistics.median(r["sharp"] for r in rows)
    for r in rows:
        r["blurred"] = r["sharp"] < med * 0.35
    (d / "_inventory.json").write_text(json.dumps(rows, indent=1), "utf-8")
    sizes = {f'{r["w"]}x{r["h"]}' for r in rows}
    gps = [r for r in rows if "x" in r]
    print(f"{len(rows)} photos; sizes {sorted(sizes)}; with GPS {len(gps)}")
    if rows[0].get("time"):
        print(f"taken {rows[0]['time']} .. {rows[-1]['time']}")
    print(f"focal 35mm-equiv: {sorted({r['focal35'] for r in rows if r.get('focal35')})}")
    print(f"sharpness median {med:.0f}; blurred {sum(r['blurred'] for r in rows)}: {[r['file'] for r in rows if r['blurred']][:12]}")
    print(f"badly exposed (>10% clipped): {sum(r['clipped'] > 0.1 for r in rows)}")
    if gps:
        xs, zs = [r["x"] for r in gps], [r["z"] for r in gps]
        print(f"area: x {min(xs):.0f}..{max(xs):.0f}, z {min(zs):.0f}..{max(zs):.0f} (local metres)")


if __name__ == "__main__":
    main(sys.argv[1])
