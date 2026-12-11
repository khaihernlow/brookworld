// Frame-time benchmark, run in the page by shot.mjs --js="$(cat tools/dev/bench.js)": each frame is timed to GPU
// completion (gl.finish), still and while the camera turns (which re-renders shadows and re-instances near trees).
(() => {
  const e = window.bw.engine, gl = e.renderer.getContext();
  e.adapt = () => {};
  const run = (n, move) => {
    const t = [];
    for (let i = 0; i < n; i++) {
      if (move) e.controls.goal.az += 0.012;
      const a = performance.now(); e.frame(); gl.finish(); t.push(performance.now() - a);
    }
    t.sort((a, b) => a - b);
    return { med: +t[n >> 1].toFixed(1), p90: +t[Math.floor(n * 0.9)].toFixed(1) };
  };
  run(15, false);
  return { still: run(40, false), moving: run(40, true), tier: e.tier.name, px: [e.renderer.domElement.width, e.renderer.domElement.height] };
})()
