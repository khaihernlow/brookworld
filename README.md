# BrookWorld

A living, 3D Stony Brook University campus that runs on real data. The buildings, terrain and trees are measured; the
sky, sun, moon, light and weather are what they are on campus right now, and the campus buses drive where they are. Inspired by
[Living Boston](https://boston.pja.fyi/) ([code](https://github.com/RealMithrandir/living-boston), MIT).

## Run it

```sh
npm install
npm run dev            # http://localhost:5173 (also on your LAN, for phones)
```

The baked campus data is already in `public/data/`, so nothing else is needed to run.

Useful URL parameters while developing:

| Parameter | Example | What it does |
|---|---|---|
| `t` | `?t=2026-12-10T16:30` | Start paused at a moment (campus time, or an ISO stamp with a zone) |
| `wx` | `?wx=rain` | Preview a weather: `clear`, `partly`, `overcast`, `rain`, `storm`, `snow`, `fog`. The weather card says "Preview (not live)" |
| `q` | `?q=low` | Force a quality tier: `low`, `medium`, `high` |
| `#x,z,dist,az,tilt` | `#40,-175,430,205,60` | Camera view (the page keeps this updated as you move, so a URL shares a view) |

Keys: drag to pan, right-drag (or Ctrl/Shift-drag) to turn and tilt, wheel to zoom; WASD/arrows, Q/E, R/F, +/-.
`L` returns to live, `,` and `.` step an hour, and the backtick key shows the frame rate. On a phone: one finger pans,
two fingers pinch, twist and tilt. Tap a building for its name and measured height.

`npm run shot -- name="t=2026-12-10T21:00&wx=clear" --hash=0,-150,350,20,78` takes a headless screenshot of the
running dev server into `tools/dev/out/` (uses the Edge or Chrome already installed; add `--mobile` for a phone).

## Re-bake the campus

```sh
npm run bake           # needs uv (https://docs.astral.sh/uv/); about 3 minutes the first time
```

`tools/bake/bake.py` streams the USGS LiDAR point cloud for the campus (57 M points) and reads OpenStreetMap through
Overpass, then writes `public/data/`. Downloads are cached under `~/.cache/brookworld` (about 130 MB of rasters; the
point cloud itself is streamed, not stored). `--relidar` streams the point cloud again, `--refresh` refetches OSM.

## How it is built

```
 OpenStreetMap ─┐
 USGS 3DEP LiDAR┴─► tools/bake (Python) ─► public/data ─► browser: Three.js, WebGL 2, hand-written shaders
 Open-Meteo + NWS (live, from the browser) ────────────────────► sky, light, clouds, rain, snow, wetness
```

| Question | Choice | Why |
|---|---|---|
| Engine | Our own, on Three.js (WebGL 2) | Living Boston's engine is tuned for a 30 km city seen from the air. A 3 km campus lets every building get far more detail, down to walking level. |
| Heights | LiDAR, not OSM | OSM has heights for almost no campus buildings. The 2014 Long Island survey gives every footprint a measured roof, stepped tiers (the HSC tower on its podium) and pitched roofs. |
| Trees | LiDAR canopy maxima | 117,000 trees at their measured height and spread. The survey flew leaf-off, so dense crowns are taken as evergreens. |
| Lighting | One physical model | Rayleigh/Mie/ozone scattering drives the sky dome, the sunlight colour, the haze colour and the image-based light, so they always agree. |
| Weather | In the browser | Open-Meteo and the NWS both allow cross-origin requests, so no server is needed yet. |
| Data size | About 2 MB over the wire | Terrain is delta-coded into byte planes and gzipped (0.78 MB); campus JSON gzips to 0.48 MB, trees 0.74 MB. |

Source layout:

- `src/astro.ts`: Sun and Moon positions (Meeus), refraction, moon phase, sidereal time for the stars.
- `src/live/weather.ts`: Open-Meteo hourly model (two days back, three ahead) blended with the latest NWS
  observation at Islip (KISP) near the present; seasons on a Long Island calendar.
- `src/engine/atmosphere.ts`, `sky.ts`: scattering model; dome with three cloud layers, sun disc, phase-lit moon,
  stars turning with sidereal time, the glow of Long Island and New York at night; light probes for image-based light.
- `src/engine/shared.ts`: uniforms and GLSL every material shares: cloud field (the same one casts the cloud shadows
  that drift across campus), aerial perspective, wetness and snow.
- `src/engine/ground.ts`: terrain mesh, OSM surfaces rasterised into masks, procedural close-up detail, puddles, snow,
  pools of lamp light, road markings, water, the land beyond the baked area.
- `src/engine/buildings.ts`: extruded footprints, tiers, gabled and hipped roofs, facade shader with windows lit by
  building use and hour.
- `src/engine/trees.ts`: two levels of detail swapped per tree on the GPU; seasons; wind sway.
- `src/engine/precip.ts`: rain, snow, lightning. `post.ts`: AO, bloom, AgX grade, SMAA. `engine.ts`: device tiers,
  shadows, adaptive resolution. `controls.ts`: map camera for mouse, touch and keys.

## What is measured and what is not

Measured: building footprints (OSM), building and tree heights, terrain (LiDAR: New York State's spring 2024 Long
Island survey via USGS, or the 2014 survey; `lidarSurvey` in `config/campus.json`), roof colours (USGS NAIP aerial
photo, August 2019), sun and moon positions, weather, bus positions. Representative: facades and window layout, which windows are lit (by building use and hour), street lamps
not in OSM (placed along lit roads), tree species beyond evergreen/deciduous. Buildings built after 2014 have
estimated heights; their cards say so.

## Live buses

`src/live/buses.ts` polls ETA Spot (`stonybrook.etaspot.net`) every 5 s: each bus's position, heading, load and next
stops. Buses ride their route's drawn shape between reports (projected onto the route, preferring the direction they
are heading, so out-and-back routes do not confuse them), lag the real bus by one report, and grow when seen from afar.
Route lines and colours come from ETA Spot. Buses not heard from in 10 minutes are parked and hidden; buses show only
while the time bar is at the present. Tap a bus or its label for its route, load and next stops.

## Next

1. **LIRR**: MTA GTFS-realtime (no key, cross-origin allowed) for trains approaching Stony Brook station, on the
   Port Jefferson Branch drawn from the LIRR static GTFS.

All four live feeds answer browsers directly, so BrookWorld can stay a static site. A small server becomes worth it
when many people visit at once (one poll shared by everyone, and history for the time bar).
3. Look: rooftop equipment and parapets, landmark materials (Wang Center, Staller, Javits), closer-up tree models,
   the Sound and the harbor to the north, real star catalogue.

## Data and credits

Map data © OpenStreetMap contributors (ODbL). Elevation, building heights and trees: USGS 3DEP, Long Island LiDAR 2014
(public domain). Weather: Open-Meteo (CC BY 4.0) and NOAA/National Weather Service (public domain).
Not affiliated with Stony Brook University.
