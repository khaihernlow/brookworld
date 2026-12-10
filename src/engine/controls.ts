import * as THREE from 'three';

/**
 * Camera that orbits a point on the ground. Mouse: drag to pan, right-drag (or ctrl/shift-drag) to turn and tilt,
 * wheel to zoom toward the cursor. Touch: one finger pans, two fingers pinch, twist and (moving together) tilt.
 * Keys: WASD or arrows pan, Q/E turn, R/F tilt, +/- zoom. Everything eases toward its goal, so motion stays smooth.
 */
export interface View { x: number; z: number; dist: number; az: number; tilt: number }

const RAD = Math.PI / 180;
interface State { tx: number; ty: number; tz: number; dist: number; az: number; el: number }

export class MapControls {
  /** goal state */
  goal: State = { tx: 0, ty: 40, tz: 0, dist: 900, az: 20 * RAD, el: 35 * RAD };
  /** eased state */
  cur: State = { ...this.goal };
  minDist = 6;
  maxDist = 7000;
  minEl = 4 * RAD;
  maxEl = 89 * RAD;
  bounds = { x0: -2000, x1: 2000, z0: -2000, z1: 2000 };
  /** set when the user moves the camera, for idle detection */
  lastInput = 0;
  private pointers = new Map<number, { x: number; y: number; button: number; mod: boolean }>();
  private grab: THREE.Vector3 | null = null;
  private pinch: { d: number; a: number; cx: number; cy: number; dist: number; az: number; el: number; my: number } | null = null;
  private keys = new Set<string>();
  private ray = new THREE.Raycaster();
  private tmpCam: THREE.PerspectiveCamera;
  private fly: { from: State; to: State; t: number; dur: number } | null = null;

  constructor(private camera: THREE.PerspectiveCamera, private el: HTMLElement, private groundAt: (x: number, z: number) => number) {
    this.tmpCam = camera.clone();
    el.style.touchAction = 'none';
    el.addEventListener('pointerdown', this.onDown);
    el.addEventListener('pointermove', this.onMove);
    el.addEventListener('pointerup', this.onUp);
    el.addEventListener('pointercancel', this.onUp);
    el.addEventListener('wheel', this.onWheel, { passive: false });
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    window.addEventListener('keydown', (e) => { if (!(e.target instanceof HTMLInputElement)) this.keys.add(e.key.toLowerCase()); });
    window.addEventListener('keyup', (e) => this.keys.delete(e.key.toLowerCase()));
    window.addEventListener('blur', () => this.keys.clear());
  }

  setView(v: View, animate = true) {
    const to = { tx: v.x, ty: this.groundAt(v.x, v.z), tz: v.z, dist: v.dist, az: v.az * RAD, el: (90 - v.tilt) * RAD };
    if (!animate) { this.goal = { ...to }; this.cur = { ...to }; this.fly = null; return; }
    // take the short way round
    let daz = to.az - this.cur.az;
    daz = ((daz + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
    to.az = this.cur.az + daz;
    const dur = Math.min(4.5, 1.6 + Math.hypot(to.tx - this.cur.tx, to.tz - this.cur.tz) / 900);
    this.fly = { from: { ...this.cur }, to, t: 0, dur };
  }

  getView(): View {
    return { x: this.goal.tx, z: this.goal.tz, dist: this.goal.dist, az: this.goal.az / RAD, tilt: 90 - this.goal.el / RAD };
  }

  private poseCamera(cam: THREE.PerspectiveCamera, s: State) {
    const fx = Math.sin(s.az), fz = -Math.cos(s.az);
    const h = Math.cos(s.el) * s.dist, v = Math.sin(s.el) * s.dist;
    cam.position.set(s.tx - fx * h, s.ty + v, s.tz - fz * h);
    cam.up.set(0, 1, 0);
    cam.lookAt(s.tx, s.ty, s.tz);
    cam.updateMatrixWorld();
  }

  /** Point on the horizontal plane through the target, under a screen position, as the goal camera sees it. */
  private groundPoint(cx: number, cy: number, planeY = this.goal.ty): THREE.Vector3 | null {
    const r = this.el.getBoundingClientRect();
    this.tmpCam.copy(this.camera);
    this.poseCamera(this.tmpCam, this.goal);
    this.tmpCam.updateProjectionMatrix();
    const ndc = new THREE.Vector2(((cx - r.left) / r.width) * 2 - 1, -((cy - r.top) / r.height) * 2 + 1);
    this.ray.setFromCamera(ndc, this.tmpCam);
    const d = this.ray.ray.direction;
    if (d.y > -0.02) return null;
    const t = (planeY - this.ray.ray.origin.y) / d.y;
    if (t < 0 || t > 40000) return null;
    return this.ray.ray.origin.clone().addScaledVector(d, t);
  }

  private onDown = (e: PointerEvent) => {
    this.el.setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, button: e.button, mod: e.ctrlKey || e.shiftKey || e.altKey || e.metaKey });
    this.fly = null;
    this.lastInput = performance.now();
    if (this.pointers.size === 1 && e.button === 0 && !(e.ctrlKey || e.shiftKey || e.altKey || e.metaKey)) this.grab = this.groundPoint(e.clientX, e.clientY);
    if (this.pointers.size === 2) this.startPinch();
  };

  private startPinch() {
    const [a, b] = [...this.pointers.values()];
    this.grab = null;
    this.pinch = { d: Math.hypot(b.x - a.x, b.y - a.y), a: Math.atan2(b.y - a.y, b.x - a.x), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, dist: this.goal.dist, az: this.goal.az, el: this.goal.el, my: (a.y + b.y) / 2 };
  }

  private onMove = (e: PointerEvent) => {
    const p = this.pointers.get(e.pointerId);
    if (!p) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    p.x = e.clientX; p.y = e.clientY;
    this.lastInput = performance.now();
    if (this.pointers.size >= 2 && this.pinch) {
      const [a, b] = [...this.pointers.values()];
      const d = Math.hypot(b.x - a.x, b.y - a.y), ang = Math.atan2(b.y - a.y, b.x - a.x);
      const my = (a.y + b.y) / 2;
      this.goal.dist = THREE.MathUtils.clamp(this.pinch.dist * (this.pinch.d / Math.max(d, 1)), this.minDist, this.maxDist);
      this.goal.az = this.pinch.az - (ang - this.pinch.a);
      // both fingers moving up or down together tilt the view
      this.goal.el = THREE.MathUtils.clamp(this.pinch.el + ((my - this.pinch.my) / this.el.clientHeight) * 2.2, this.minEl, this.maxEl);
      return;
    }
    const rotate = p.button === 2 || p.button === 1 || p.mod;
    if (rotate) {
      this.goal.az -= (dx / this.el.clientWidth) * Math.PI * 1.4;
      this.goal.el = THREE.MathUtils.clamp(this.goal.el + (dy / this.el.clientHeight) * 2.0, this.minEl, this.maxEl);
    } else if (this.grab) {
      const now = this.groundPoint(e.clientX, e.clientY, this.grab.y);
      if (now) {
        this.goal.tx += this.grab.x - now.x;
        this.goal.tz += this.grab.z - now.z;
        this.clampTarget();
      }
    }
  };

  private onUp = (e: PointerEvent) => {
    this.pointers.delete(e.pointerId);
    this.pinch = null;
    this.grab = null;
    if (this.pointers.size === 2) this.startPinch();
    if (this.pointers.size === 1) {
      const [p] = [...this.pointers.values()];
      if (p.button === 0) this.grab = this.groundPoint(p.x, p.y);
    }
  };

  private onWheel = (e: WheelEvent) => {
    e.preventDefault();
    this.fly = null;
    this.lastInput = performance.now();
    const k = Math.exp(Math.max(-1, Math.min(1, e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0016))));
    const newDist = THREE.MathUtils.clamp(this.goal.dist * k, this.minDist, this.maxDist);
    const f = newDist / this.goal.dist;
    const p = this.groundPoint(e.clientX, e.clientY);
    if (p) {
      this.goal.tx = p.x + (this.goal.tx - p.x) * f;
      this.goal.tz = p.z + (this.goal.tz - p.z) * f;
      this.clampTarget();
    }
    this.goal.dist = newDist;
  };

  private clampTarget() {
    this.goal.tx = THREE.MathUtils.clamp(this.goal.tx, this.bounds.x0, this.bounds.x1);
    this.goal.tz = THREE.MathUtils.clamp(this.goal.tz, this.bounds.z0, this.bounds.z1);
  }

  /** Eases toward the goal and poses the camera. Returns true if the camera moved noticeably. */
  update(dt: number): boolean {
    const k = this.keys;
    if (k.size) {
      const sp = this.goal.dist * 0.9 * dt;
      const fx = Math.sin(this.goal.az), fz = -Math.cos(this.goal.az);
      let mx = 0, mz = 0;
      if (k.has('w') || k.has('arrowup')) { mx += fx; mz += fz; }
      if (k.has('s') || k.has('arrowdown')) { mx -= fx; mz -= fz; }
      if (k.has('a') || k.has('arrowleft')) { mx += fz; mz -= fx; }
      if (k.has('d') || k.has('arrowright')) { mx -= fz; mz += fx; }
      this.goal.tx += mx * sp; this.goal.tz += mz * sp;
      if (k.has('q')) this.goal.az -= dt * 1.2;
      if (k.has('e')) this.goal.az += dt * 1.2;
      if (k.has('r')) this.goal.el = Math.min(this.maxEl, this.goal.el + dt);
      if (k.has('f')) this.goal.el = Math.max(this.minEl, this.goal.el - dt);
      if (k.has('=') || k.has('+')) this.goal.dist = Math.max(this.minDist, this.goal.dist * (1 - dt * 1.5));
      if (k.has('-') || k.has('_')) this.goal.dist = Math.min(this.maxDist, this.goal.dist * (1 + dt * 1.5));
      this.clampTarget();
      this.fly = null;
      this.lastInput = performance.now();
    }
    if (this.fly) {
      const f = this.fly;
      f.t = Math.min(1, f.t + dt / f.dur);
      const e = f.t < 0.5 ? 4 * f.t ** 3 : 1 - (-2 * f.t + 2) ** 3 / 2;
      // rise on long flights so the camera clears the campus
      const span = Math.hypot(f.to.tx - f.from.tx, f.to.tz - f.from.tz);
      const lift = Math.sin(Math.PI * e) * Math.min(span * 0.35, 900);
      for (const key of ['tx', 'tz', 'az', 'el'] as const) this.goal[key] = f.from[key] + (f.to[key] - f.from[key]) * e;
      this.goal.dist = Math.exp(Math.log(f.from.dist) + (Math.log(f.to.dist) - Math.log(f.from.dist)) * e) + lift;
      if (f.t >= 1) this.fly = null;
      Object.assign(this.cur, this.goal);
    }
    // the target rides the ground
    this.goal.ty = this.groundAt(this.goal.tx, this.goal.tz);
    const a = 1 - Math.exp(-dt * 10);
    const before = { ...this.cur };
    this.cur.tx += (this.goal.tx - this.cur.tx) * a;
    this.cur.ty += (this.goal.ty - this.cur.ty) * a;
    this.cur.tz += (this.goal.tz - this.cur.tz) * a;
    this.cur.az += (this.goal.az - this.cur.az) * a;
    this.cur.el += (this.goal.el - this.cur.el) * a;
    this.cur.dist = Math.exp(Math.log(this.cur.dist) + (Math.log(this.goal.dist) - Math.log(this.cur.dist)) * a);
    this.poseCamera(this.camera, this.cur);
    // never below the ground (or into a hill behind the target)
    const gy = this.groundAt(this.camera.position.x, this.camera.position.z) + 1.7;
    if (this.camera.position.y < gy) {
      this.camera.position.y = gy;
      this.camera.lookAt(this.cur.tx, this.cur.ty, this.cur.tz);
      this.camera.updateMatrixWorld();
    }
    // near plane follows height so close views stay sharp and far ones free of z-fighting
    const hAbove = Math.max(1, this.camera.position.y - gy + 1.7);
    const near = THREE.MathUtils.clamp(Math.min(hAbove, this.cur.dist) * 0.08, 0.25, 40);
    if (Math.abs(this.camera.near - near) / near > 0.1) { this.camera.near = near; this.camera.updateProjectionMatrix(); }
    return Math.abs(before.tx - this.cur.tx) + Math.abs(before.tz - this.cur.tz) + Math.abs(before.dist - this.cur.dist) * 0.2 + Math.abs(before.az - this.cur.az) * 200 + Math.abs(before.el - this.cur.el) * 200 > 0.05;
  }
}
