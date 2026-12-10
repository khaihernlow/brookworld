// Checks that the map receives drags: what is under the screen centre, and whether a drag moves the camera.
import { chromium } from 'playwright-core';
const b = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true, args: ['--use-angle=d3d11', '--enable-gpu'] });
const p = await b.newPage({ viewport: { width: 1600, height: 900 } });
await p.goto('http://localhost:5173/');
await p.waitForSelector('#loader.done', { timeout: 120000 });
await p.waitForTimeout(6000);
const under = await p.evaluate(() => { const e = document.elementFromPoint(800, 450); return e.id || e.className || e.tagName; });
const before = await p.evaluate(() => ({ ...window.bw.engine.controls.goal }));
await p.mouse.move(800, 450); await p.mouse.down(); await p.mouse.move(600, 350, { steps: 10 }); await p.mouse.up();
await p.waitForTimeout(500);
const after = await p.evaluate(() => ({ ...window.bw.engine.controls.goal }));
console.log('under centre:', under, '| target moved', Math.round(Math.hypot(after.tx - before.tx, after.tz - before.tz)), 'm');
await b.close();
