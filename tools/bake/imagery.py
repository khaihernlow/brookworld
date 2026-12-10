"""Aerial photography of campus, resampled onto the bake's local grid.

Source: USGS National Map orthoimagery (NAIP, flown 9 August 2019 over campus; public domain). New York State's newer
photography (to spring 2025) would be better, but its server refuses connections from this network; swap it in here
when it can be reached.

The photo is from summer, so it is never shown as the ground (it would put leaves on December trees and bake in one
day's shadows). It is used to measure what does not change with the season: the colour of each roof.
"""
import io
import os
from pathlib import Path

import numpy as np
import requests
from PIL import Image

from geo import LAT0, LON0, M_PER_DEG_LAT, M_PER_DEG_LON, ll_to_merc

CACHE = Path(os.environ.get("BROOKWORLD_CACHE", Path.home() / ".cache" / "brookworld")) / "imagery"
URL = "https://imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPImagery/ImageServer/exportImage"
SOURCE = "USGS NAIP orthoimagery, August 2019"


def _export(bbox, w, h, name):
    path = CACHE / f"{name}.jpg"
    if not path.exists():
        last = None
        for _ in range(4):
            try:
                r = requests.get(URL, params={
                    "bbox": ",".join(f"{v:.3f}" for v in bbox), "bboxSR": 3857, "imageSR": 3857,
                    "size": f"{w},{h}", "format": "jpg", "f": "image",
                }, timeout=180, headers={"User-Agent": "brookworld-bake/0.1"})
                r.raise_for_status()
                if not r.headers.get("content-type", "").startswith("image"):
                    raise RuntimeError(r.text[:200])
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(r.content)
                break
            except Exception as e:  # noqa: BLE001 (the service sometimes answers 502)
                last = e
        else:
            raise RuntimeError(f"imagery: {last}")
    return np.asarray(Image.open(io.BytesIO(path.read_bytes())).convert("RGB"))


def on_grid(x0, z0, nx, nz, res, tiles=3):
    """RGB (uint8, shape nz x nx x 3) for each cell of a local grid, from tiles x tiles requests in Web Mercator."""
    out = np.zeros((nz, nx, 3), np.uint8)
    for i, rr in enumerate(np.array_split(np.arange(nz), tiles)):
        for j, cc in enumerate(np.array_split(np.arange(nx), tiles)):
            # cell centres of this block, to Mercator
            xs = x0 + (cc + 0.5) * res
            zs = z0 + (rr + 0.5) * res
            lon = LON0 + xs / M_PER_DEG_LON
            lat = LAT0 - zs / M_PER_DEG_LAT
            mx = np.array([ll_to_merc(LAT0, v)[0] for v in lon])
            my = np.array([ll_to_merc(v, LON0)[1] for v in lat])
            pad = 4.0
            X0, X1, Y0, Y1 = mx.min() - pad, mx.max() + pad, my.min() - pad, my.max() + pad
            w, h = len(cc) + 8, len(rr) + 8
            img = _export((X0, Y0, X1, Y1), w, h, f"naip_{i}_{j}_{w}x{h}_{X0:.0f}_{Y0:.0f}")
            ih, iw = img.shape[:2]
            col = np.clip(((mx - X0) / (X1 - X0) * iw).astype(int), 0, iw - 1)
            row = np.clip(((Y1 - my) / (Y1 - Y0) * ih).astype(int), 0, ih - 1)
            out[rr[0]:rr[-1] + 1, cc[0]:cc[-1] + 1] = img[row[:, None], col[None, :]]
    return out
