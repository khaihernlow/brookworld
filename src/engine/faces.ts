/** Reading a traced building outline as faces (shared by buildings.ts and landmarks.ts). */

/**
 * Faces of a traced outline: consecutive parallel edges, joined across short perpendicular jogs, read as one wall.
 * OpenStreetMap often traces every recess of a facade, so a 40 m face can arrive as a dozen short edges; facades
 * laid out per face (windows running its whole length, piers at its true ends) need the face, not the edge.
 * Returns, per edge, where it starts along its face and the face's length; jogs keep their own (short) length.
 */
export function faceRuns(ring: number[]) {
  const n = ring.length / 2;
  const P = (i: number) => [ring[(i % n) * 2], ring[(i % n) * 2 + 1]];
  const len: number[] = [], dir: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const [ax, az] = P(i), [bx, bz] = P(i + 1);
    const l = Math.hypot(bx - ax, bz - az) || 1e-6;
    len.push(l); dir.push([(bx - ax) / l, (bz - az) / l]);
  }
  const u0 = new Array(n).fill(0), fl = len.slice();
  const par = (a: number, b: number) => dir[a][0] * dir[b][0] + dir[a][1] * dir[b][1] > 0.93;
  // start where a face begins: an edge not continuing the face before it
  let start = 0;
  for (let i = 0; i < n; i++) { const p = (i + n - 1) % n, pp = (i + n - 2) % n; if (!par(i, p) && !(len[p] < 1.6 && par(i, pp))) { start = i; break; } }
  let face: number[] = [], D = 0, ox = 0, oz = 0;
  const close = () => {
    if (!face.length) return;
    const ends = face.filter((e) => par(e, D)).map((e) => { const [bx, bz] = P(e + 1); return (bx - ox) * dir[D][0] + (bz - oz) * dir[D][1]; });
    const L = Math.max(...ends, 0);
    for (const e of face) if (par(e, D)) fl[e] = L;
    face = [];
  };
  for (let k = 0; k < n; k++) {
    const i = (start + k) % n;
    if (face.length && par(i, D)) {
      const [ax, az] = P(i);
      u0[i] = (ax - ox) * dir[D][0] + (az - oz) * dir[D][1];
      face.push(i);
    } else if (face.length && len[i] < 1.6 && par((i + 1) % n, D)) {
      face.push(i); // a jog: it stays a short wall of its own
    } else {
      close();
      D = i; [ox, oz] = P(i); u0[i] = 0; face = [i];
    }
  }
  close();
  return { u0, fl };
}


/** The same as walls: each face's edges that run along it (jogs left out), and its length. */
export function faces(ring: number[]) {
  const n = ring.length / 2;
  const { u0, fl } = faceRuns(ring);
  const out: { edges: number[]; L: number }[] = [];
  for (let i = 0; i < n; i++) {
    if (u0[i] === 0 && fl[i] > 0) {
      const edges = [i];
      for (let k = 1; k < n; k++) {
        const j = (i + k) % n;
        if (u0[j] === 0) break;
        if (fl[j] === fl[i]) edges.push(j);
      }
      out.push({ edges, L: fl[i] });
    }
  }
  return out;
}
