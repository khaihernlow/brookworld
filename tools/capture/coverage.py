"""Map of where each photo of a capture was taken, over the campus plan (buildings, water, roads, paths).

    uv run --project tools/bake python tools/capture/coverage.py C:/Users/you/BrookWorld-captures/roth-pond

Reads <folder>/_inventory.json (and _sparse.json if present: photos the test reconstruction could not place are
drawn as red rings). Writes <folder>/_coverage.png.
"""
import json
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[2]


def main(folder: str):
    src = Path(folder)
    inv = [r for r in json.loads((src / "_inventory.json").read_text("utf-8")) if "x" in r]
    unplaced = set()
    sp = src / "_sparse.json"
    if sp.exists():
        unplaced = set(json.loads(sp.read_text("utf-8"))["unplaced"])
    doc = json.loads((ROOT / "public" / "data" / "campus.json").read_text("utf-8"))
    pad = 45
    x0, x1 = min(r["x"] for r in inv) - pad, max(r["x"] for r in inv) + pad
    z0, z1 = min(r["z"] for r in inv) - pad, max(r["z"] for r in inv) + pad
    scale = 1400 / max(x1 - x0, z1 - z0)
    W, H = int((x1 - x0) * scale), int((z1 - z0) * scale) + 60
    img = Image.new("RGB", (W, H), (236, 232, 222))
    d = ImageDraw.Draw(img)
    P = lambda x, z: ((x - x0) * scale, (z - z0) * scale)
    ring = lambda r: [P(r[i], r[i + 1]) for i in range(0, len(r), 2)]
    for a in doc["areas"]:
        col = {"water": (120, 160, 200), "grass": (200, 220, 180), "parking": (205, 205, 205), "plaza": (225, 220, 210), "wood": (185, 205, 170)}.get(a["k"])
        if col and len(a["r"]) >= 6:
            d.polygon(ring(a["r"]), fill=col)
    for l in doc["lines"]:
        if l["k"] in ("road", "foot") and len(l["p"]) >= 4:
            d.line(ring(l["p"]), fill=(150, 150, 150) if l["k"] == "road" else (175, 165, 150), width=max(1, int(l["w"] * scale * (1 if l["k"] == "road" else 0.6))))
    for b in doc["buildings"]:
        for r in b["r"]:
            if len(r) >= 6:
                d.polygon(ring(r), fill=(150, 120, 105), outline=(90, 70, 60))
    try:
        font = ImageFont.truetype("arial.ttf", 18)
    except OSError:
        font = ImageFont.load_default()
    n = len(inv)
    for i, r in enumerate(inv):
        px, pz = P(r["x"], r["z"])
        t = i / max(1, n - 1)
        col = (int(40 + 200 * t), int(90 + 60 * (1 - abs(t - 0.5) * 2)), int(230 - 190 * t))  # blue (first) .. red-orange (last)
        rad = 6
        if r.get("blurred"):
            d.line([(px - 7, pz - 7), (px + 7, pz + 7)], fill=(0, 0, 0), width=3)
            d.line([(px - 7, pz + 7), (px + 7, pz - 7)], fill=(0, 0, 0), width=3)
        else:
            d.ellipse([px - rad, pz - rad, px + rad, pz + rad], fill=col, outline=(255, 255, 255))
        if r["file"] in unplaced:
            d.ellipse([px - 11, pz - 11, px + 11, pz + 11], outline=(220, 0, 0), width=3)
    # scale bar and legend
    sb = 50 * scale
    d.rectangle([20, H - 40, 20 + sb, H - 32], fill=(30, 30, 30))
    d.text((20, H - 28), "50 m", fill=(30, 30, 30), font=font)
    d.text((140, H - 50), f"{n} photos  ·  blue = first, orange = last  ·  X = blurred  ·  red ring = not placed in 3D  ·  north up", fill=(30, 30, 30), font=font)
    img.save(src / "_coverage.png")
    print(src / "_coverage.png")


if __name__ == "__main__":
    main(sys.argv[1])
