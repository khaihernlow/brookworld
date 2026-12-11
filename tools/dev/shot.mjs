// Screenshots of the running dev server, for looking at changes without a person at the screen.
//   node tools/dev/shot.mjs [name=query ...]      e.g.  node tools/dev/shot.mjs noon="t=2026-12-10T12:00" night="t=2026-12-10T22:00"
// Options: --base=http://localhost:5173 --w=1600 --h=900 --mobile --wait=6000 --hash=x,z,dist,az,tilt --js="code run in the page"
// Uses the Chrome (or Edge) already installed; writes tools/dev/out/<name>.png and prints the page's console errors.
import { chromium } from 'playwright-core';
import { mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, 'out');
mkdirSync(out, { recursive: true });
const args = process.argv.slice(2);
const opt = Object.fromEntries(args.filter((a) => a.startsWith('--')).map((a) => { const i = a.indexOf('='); return i < 0 ? [a.slice(2), true] : [a.slice(2, i), a.slice(i + 1)]; }));
const shots = args.filter((a) => !a.startsWith('--')).map((a) => { const i = a.indexOf('='); return [a.slice(0, i), a.slice(i + 1)]; });
if (!shots.length) shots.push(['now', '']);
const base = opt.base ?? 'http://localhost:5173/';
const exe = opt.exe ?? ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(existsSync);
const mobile = !!opt.mobile;
const browser = await chromium.launch({
  executablePath: exe,
  headless: true,
  args: ['--use-angle=d3d11', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-unsafe-swiftshader'],
});
const ctx = await browser.newContext({
  viewport: { width: +(opt.w ?? (mobile ? 390 : 1600)), height: +(opt.h ?? (mobile ? 844 : 900)) },
  deviceScaleFactor: +(opt.dpr ?? (mobile ? 3 : 1)), isMobile: mobile, hasTouch: mobile,
});
for (const [name, query] of shots) {
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`${m.type()}: ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  const url = `${base}?${query}${opt.hash ? '#' + opt.hash : ''}`;
  const t0 = Date.now();
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForSelector('#loader.done', { timeout: 120000 }).catch(() => errors.push('loader never finished'));
  await page.waitForTimeout(+(opt.wait ?? 5000));
  // --js="code": run in the page (window.bw is the engine, clock and data), then let it settle
  // --cpuprofile: record a JavaScript CPU profile around --js and print the functions with the most self time
  let cdp = null;
  if (opt.cpuprofile) { cdp = await page.context().newCDPSession(page); await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 200 }); await cdp.send('Profiler.start'); }
  if (opt.js) { const r = await page.evaluate(opt.js).catch((e) => `js error: ${e.message}`); if (r !== undefined) console.log('   js:', JSON.stringify(r)); }
  if (cdp) {
    const { profile } = await cdp.send('Profiler.stop');
    const self = new Map(), byId = new Map(profile.nodes.map((n) => [n.id, n]));
    const dts = profile.timeDeltas; let total = 0;
    profile.samples.forEach((id, i) => { const n = byId.get(id); const f = n.callFrame; const k = `${f.functionName || '(anon)'} ${f.url.split('/').pop()}:${f.lineNumber + 1}`; self.set(k, (self.get(k) ?? 0) + dts[i] / 1000); total += dts[i] / 1000; });
    console.log(`   cpu profile: ${total.toFixed(0)} ms`);
    for (const [k, v] of [...self].sort((a, b) => b[1] - a[1]).slice(0, +(opt.top ?? 18))) console.log(`   ${v.toFixed(0).padStart(7)} ms  ${k}`);
    // --stack=fnName: the call chains that lead to it, by time
    if (opt.stack) {
      const parent = new Map(); for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
      const chains = new Map();
      profile.samples.forEach((id, i) => {
        const n = byId.get(id); if (n.callFrame.functionName !== opt.stack) return;
        const parts = []; let p = parent.get(id);
        while (p !== undefined && parts.length < 9) { const f = byId.get(p).callFrame; parts.push(`${f.functionName || '(anon)'}:${f.lineNumber + 1}`); p = parent.get(p); }
        const k = parts.join(' < '); chains.set(k, (chains.get(k) ?? 0) + dts[i] / 1000);
      });
      for (const [k, v] of [...chains].sort((a, b) => b[1] - a[1]).slice(0, 6)) console.log(`   ${v.toFixed(0).padStart(7)} ms  ${k}`);
    }
  }
  if (opt.js) await page.waitForTimeout(3000);
  const info = await page.evaluate(() => {
    const bw = window.bw;
    if (!bw) return null;
    const e = bw.engine;
    const u = (k) => { const v = bw.U[k].value; return typeof v === 'number' ? +v.toFixed(4) : v.toArray ? v.toArray().map((x) => +x.toFixed(4)) : v; };
    const uni = Object.fromEntries(['uExposure', 'uSunColor', 'uFogColor', 'uFogDensity', 'uSunScatter', 'uNight', 'uLamps', 'uOvercast', 'uCloudLow', 'uWet', 'uSnow', 'uLeaf'].map((k) => [k, u(k)]));
    return { uni, tier: e.tier.name, fps: Math.round(e.fps), calls: e.renderer.info.render.calls, tris: e.renderer.info.render.triangles, gpu: (() => { const gl = e.renderer.getContext(); const d = gl.getExtension('WEBGL_debug_renderer_info'); return d ? gl.getParameter(d.UNMASKED_RENDERER_WEBGL) : '?'; })() };
  }).catch(() => null);
  const file = join(out, `${name}.png`);
  await page.screenshot({ path: file });
  console.log(`${name}: ${file} (${((Date.now() - t0) / 1000).toFixed(1)} s) ${JSON.stringify(info)}`);
  for (const e of [...new Set(errors)].slice(0, 15)) console.log('   ' + e.slice(0, 400));
  await page.close();
}
await browser.close();
