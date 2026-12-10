import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { patchMaterial } from './shared.ts';

/**
 * A Stony Brook transit bus, built from parts: white body with the university's red skirt, a dark window band,
 * roof units, wheels, head and tail lights, an amber destination sign, and a roof stripe in the route's colour
 * (not on the real buses: it makes the route readable from above).
 *
 * Part kinds (attribute aKind): 0 paint, 1 glass, 2 rubber, 3 headlight, 4 taillight, 5 sign, 6 route stripe.
 * Local frame: +z forward, y up, origin on the ground at the centre of the wheelbase.
 */
export interface BusSize { length: number; width: number; height: number }
export const FULL: BusSize = { length: 12.2, width: 2.6, height: 3.2 };
export const SHUTTLE: BusSize = { length: 7.4, width: 2.3, height: 2.9 };

const WHITE = new THREE.Color('#e9e9e6');
const SBU_RED = new THREE.Color('#990000');
const GREY = new THREE.Color('#55585c');
const BLACK = new THREE.Color('#111214');

function part(g: THREE.BufferGeometry, kind: number, color: THREE.Color, x: number, y: number, z: number) {
  g.translate(x, y, z);
  const n = g.attributes.position.count;
  const col = new Float32Array(n * 3), k = new Float32Array(n);
  for (let i = 0; i < n; i++) { col[i * 3] = color.r; col[i * 3 + 1] = color.g; col[i * 3 + 2] = color.b; k[i] = kind; }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setAttribute('aKind', new THREE.BufferAttribute(k, 1));
  if (g.index) g = g.toNonIndexed();
  g.deleteAttribute('uv');
  return g;
}

/** One bus geometry, with its route colour baked into the roof stripe. */
export function busGeometry(s: BusSize, routeColor: THREE.Color): THREE.BufferGeometry {
  const L = s.length, W = s.width, H = s.height;
  const floor = 0.42; // body clears the road by this much
  const bodyH = H - floor - 0.25;
  const parts: THREE.BufferGeometry[] = [];
  const box = (w: number, h: number, d: number) => new THREE.BoxGeometry(w, h, d);
  // body and red skirt
  parts.push(part(box(W, bodyH - 0.55, L), 0, WHITE, 0, floor + 0.55 + (bodyH - 0.55) / 2, 0));
  parts.push(part(box(W + 0.01, 0.55, L + 0.01), 0, SBU_RED, 0, floor + 0.275, 0));
  // window bands down both sides, windscreen and rear window
  const winY = floor + 0.95 + (bodyH - 1.35) / 2, winH = bodyH - 1.35;
  parts.push(part(box(W + 0.03, winH, L * 0.78), 1, BLACK, 0, winY, -L * 0.04));
  parts.push(part(box(W * 0.92, bodyH - 0.9, 0.04), 1, BLACK, 0, floor + 0.75 + (bodyH - 0.9) / 2, L / 2 + 0.01));
  parts.push(part(box(W * 0.8, winH * 0.8, 0.04), 1, BLACK, 0, winY + 0.1, -L / 2 - 0.01));
  // destination sign above the windscreen
  parts.push(part(box(W * 0.75, 0.28, 0.05), 5, BLACK, 0, floor + bodyH - 0.2, L / 2 + 0.03));
  // roof: equipment pod and the route stripe
  parts.push(part(box(W * 0.7, 0.3, L * 0.32), 0, GREY, 0, floor + bodyH + 0.15, -L * 0.18));
  parts.push(part(box(W * 0.5, 0.04, L * 0.9), 6, routeColor, 0, floor + bodyH + 0.02, 0));
  // lights
  for (const sx of [-1, 1]) {
    parts.push(part(box(0.32, 0.16, 0.05), 3, WHITE, sx * (W / 2 - 0.3), floor + 0.75, L / 2 + 0.02));
    parts.push(part(box(0.22, 0.45, 0.05), 4, SBU_RED, sx * (W / 2 - 0.18), floor + 1.0, -L / 2 - 0.02));
  }
  // wheels
  const wheel = () => new THREE.CylinderGeometry(0.5, 0.5, 0.32, 14).rotateZ(Math.PI / 2);
  for (const z of [L / 2 - L * 0.2, -L / 2 + L * 0.22]) for (const sx of [-1, 1]) parts.push(part(wheel(), 2, BLACK, sx * (W / 2 - 0.14), 0.5, z));
  const g = mergeGeometries(parts)!;
  g.computeBoundingSphere();
  return g;
}

export function busMaterial(): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.45, metalness: 0.0 });
  patchMaterial(m, {
    vertexHeader: 'attribute float aKind; varying float vKind;',
    vertexBegin: 'vKind = aKind;',
    fragmentHeader: 'varying float vKind; float bwBusRough = 0.4;',
    fragmentColor: /* glsl */ `
      if (vKind > 0.5 && vKind < 1.5) { diffuseColor.rgb = vec3(0.02, 0.025, 0.03); bwBusRough = 0.05; }
      else if (vKind > 1.5 && vKind < 2.5) { bwBusRough = 0.9; }
      diffuseColor.rgb *= mix(1.0, 0.8, uWet);`,
    afterRoughness: 'roughnessFactor = bwBusRough;',
    emissive: /* glsl */ `
      if (vKind > 2.5 && vKind < 3.5) totalEmissiveRadiance += vec3(1.0, 0.96, 0.88) * (0.05 + uLamps * 7.0);
      else if (vKind > 3.5 && vKind < 4.5) totalEmissiveRadiance += vec3(1.0, 0.06, 0.03) * (0.2 + uLamps * 2.5);
      else if (vKind > 4.5 && vKind < 5.5) totalEmissiveRadiance += vec3(1.0, 0.55, 0.08) * (0.5 + uLamps * 1.5);
      else if (vKind > 5.5) totalEmissiveRadiance += diffuseColor.rgb * (0.15 + uLamps * 0.6);
      else if (vKind > 0.5 && vKind < 1.5) totalEmissiveRadiance += vec3(1.0, 0.92, 0.78) * uLamps * 0.35; // lit cabin`,
  }, 'bus');
  return m;
}
