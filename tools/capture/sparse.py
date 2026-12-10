"""Test reconstruction of a capture folder with COLMAP (structure from motion): where every photo was taken from,
and a sparse cloud of 3D points. It answers "is the capture good enough?" before any full-quality work.

    uv run --project tools/bake python tools/capture/sparse.py C:/Users/you/BrookWorld-captures/roth-pond [--size 2000]

Run tools/capture/inventory.py first (it marks blurred photos, which are left out). Work goes to
~/.cache/brookworld/recon/<folder name>/; a summary is written to <capture folder>/_sparse.json.
"""
import json
import math
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pycolmap
from PIL import Image

T0 = time.time()


def log(m):
    print(f"[{time.time() - T0:6.0f}s] {m}", flush=True)


def main(folder: str, size: int = 2000):
    src = Path(folder)
    inv = {r["file"]: r for r in json.loads((src / "_inventory.json").read_text("utf-8"))}
    keep = [f for f, r in inv.items() if not r["blurred"]]
    work = Path(os.environ.get("BROOKWORLD_CACHE", Path.home() / ".cache" / "brookworld")) / "recon" / src.name
    images = work / f"images_{size}"
    images.mkdir(parents=True, exist_ok=True)

    # downscaled copies that keep their EXIF (focal length for the camera model, GPS for pairing)
    def shrink(name):
        out = images / name
        if not out.exists():
            im = Image.open(src / name)
            exif = im.info.get("exif")
            im.thumbnail((size, size), Image.LANCZOS)
            im.save(out, quality=93, exif=exif) if exif else im.save(out, quality=93)
    with ThreadPoolExecutor(8) as ex:
        list(ex.map(shrink, keep))
    log(f"{len(keep)} photos at {size} px (left out {len(inv) - len(keep)} blurred)")

    db = work / f"database_{size}.db"
    if db.exists():
        db.unlink()
    ext = pycolmap.FeatureExtractionOptions()
    try:
        ext.sift.max_num_features = 8192
    except AttributeError:
        pass
    pycolmap.extract_features(db, images, image_names=sorted(keep), camera_mode=pycolmap.CameraMode.SINGLE, extraction_options=ext)
    log("features extracted")

    # pairs: each photo with the next ones you took, and with any photo taken within 30 m of it at another time
    seq = pycolmap.SequentialPairingOptions()
    seq.overlap = 20
    try:
        seq.quadratic_overlap = True
    except AttributeError:
        pass
    pycolmap.match_sequential(db, pairing_options=seq)
    log("sequential matching done")
    gps = {f: (inv[f]["x"], inv[f]["z"]) for f in keep if "x" in inv[f]}
    names = sorted(gps)
    pairs = []
    for i, a in enumerate(names):
        for b in names[i + 21:]:
            if math.dist(gps[a], gps[b]) < 30:
                pairs.append((a, b))
    if pairs and hasattr(pycolmap, "match_imported"):
        lst = work / "gps_pairs.txt"
        lst.write_text("\n".join(f"{a} {b}" for a, b in pairs))
        opt = pycolmap.ImportedPairingOptions()
        opt.match_list_path = str(lst)
        pycolmap.match_imported(db, pairing_options=opt)
        log(f"matched {len(pairs)} more pairs of photos taken near each other at different times")
    else:
        log(f"{len(pairs)} revisit pairs found, but this pycolmap cannot import pair lists; sequential only")

    out = work / f"sparse_{size}"
    out.mkdir(exist_ok=True)
    recs = pycolmap.incremental_mapping(db, images, out)
    log(f"mapping done: {len(recs)} model(s)")
    summary = []
    for idx, rec in sorted(recs.items(), key=lambda kv: -kv[1].num_reg_images()):
        summary.append({
            "model": idx, "photos": rec.num_reg_images(), "points": rec.num_points3D(),
            "reproj_px": round(rec.compute_mean_reprojection_error(), 3),
            "photos_list": sorted(img.name for img in rec.images.values()),
        })
        log(f"  model {idx}: {rec.num_reg_images()} photos placed, {rec.num_points3D():,} points, reprojection {rec.compute_mean_reprojection_error():.2f} px")
    placed = {n for s in summary for n in s["photos_list"]}
    summary_doc = {"size": size, "used": len(keep), "placed": len(placed), "unplaced": sorted(set(keep) - placed), "models": summary}
    (src / "_sparse.json").write_text(json.dumps(summary_doc, indent=1), "utf-8")
    log(f"placed {len(placed)} of {len(keep)} photos; {len(summary)} separate model(s)")


if __name__ == "__main__":
    a = sys.argv[1:]
    main(a[0], int(a[a.index("--size") + 1]) if "--size" in a else 2000)
