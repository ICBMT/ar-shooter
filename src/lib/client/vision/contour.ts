// Turns a soft mask (values > 0 are "inside") into one smooth closed outline (marching squares).

/** Returns [x0,y0,x1,y1,…] of the longest contour, in grid cells, resampled to `count` points. */
export function traceContour(grid: Float32Array, w: number, h: number, count = 96): Float32Array | null {
  const W = w + 2, H = h + 2; // one cell of "outside" all round, so every loop closes
  const at = (x: number, y: number) => (x < 1 || y < 1 || x > w || y > h ? -1 : grid[(y - 1) * w + x - 1]);
  const points = new Map<number, [number, number]>();
  const links = new Map<number, number[]>();
  // Edge ids: horizontal edge (x,y)→(x+1,y) is even, vertical edge (x,y)→(x,y+1) is odd.
  const edge = (x: number, y: number, vertical: boolean) => {
    const id = (y * W + x) * 2 + (vertical ? 1 : 0);
    if (!points.has(id)) {
      const a = at(x, y), b = vertical ? at(x, y + 1) : at(x + 1, y);
      const t = a / (a - b || 1);
      points.set(id, vertical ? [x - 0.5, y - 0.5 + t] : [x - 0.5 + t, y - 0.5]);
    }
    return id;
  };
  const link = (a: number, b: number) => {
    (links.get(a) ?? links.set(a, []).get(a)!).push(b);
    (links.get(b) ?? links.set(b, []).get(b)!).push(a);
  };

  for (let y = 0; y < H - 1; y++) {
    for (let x = 0; x < W - 1; x++) {
      const code = (at(x, y) > 0 ? 1 : 0) | (at(x + 1, y) > 0 ? 2 : 0) | (at(x + 1, y + 1) > 0 ? 4 : 0) | (at(x, y + 1) > 0 ? 8 : 0);
      if (code === 0 || code === 15) continue;
      const top = () => edge(x, y, false), bottom = () => edge(x, y + 1, false);
      const left = () => edge(x, y, true), right = () => edge(x + 1, y, true);
      switch (code) {
        case 1: case 14: link(left(), top()); break;
        case 2: case 13: link(top(), right()); break;
        case 3: case 12: link(left(), right()); break;
        case 4: case 11: link(right(), bottom()); break;
        case 6: case 9: link(top(), bottom()); break;
        case 7: case 8: link(left(), bottom()); break;
        case 5: link(left(), top()); link(right(), bottom()); break;
        case 10: link(top(), right()); link(left(), bottom()); break;
      }
    }
  }

  const visited = new Set<number>();
  let best: number[] = [];
  for (const start of links.keys()) {
    if (visited.has(start)) continue;
    const loop = [start];
    visited.add(start);
    for (let cur = start; ; ) {
      const next = links.get(cur)!.find((n) => !visited.has(n));
      if (next === undefined) break;
      visited.add(next);
      loop.push(next);
      cur = next;
    }
    if (loop.length > best.length) best = loop;
  }
  if (best.length < 8) return null;

  // Resample evenly along the loop, then soften the stair steps.
  const pts = best.map((id) => points.get(id)!);
  const lengths = [0];
  for (let i = 1; i <= pts.length; i++) {
    const a = pts[i - 1], b = pts[i % pts.length];
    lengths.push(lengths[i - 1] + Math.hypot(b[0] - a[0], b[1] - a[1]));
  }
  const total = lengths[pts.length];
  const n = Math.min(count, pts.length);
  const even = new Float32Array(n * 2);
  for (let i = 0, j = 0; i < n; i++) {
    const d = (i / n) * total;
    while (lengths[j + 1] < d) j++;
    const t = (d - lengths[j]) / (lengths[j + 1] - lengths[j] || 1);
    const a = pts[j], b = pts[(j + 1) % pts.length];
    even[i * 2] = a[0] + (b[0] - a[0]) * t;
    even[i * 2 + 1] = a[1] + (b[1] - a[1]) * t;
  }
  const out = new Float32Array(n * 2);
  for (let i = 0; i < n * 2; i += 2) {
    const p = (i - 2 + n * 2) % (n * 2), q = (i + 2) % (n * 2);
    out[i] = even[p] * 0.25 + even[i] * 0.5 + even[q] * 0.25;
    out[i + 1] = even[p + 1] * 0.25 + even[i + 1] * 0.5 + even[q + 1] * 0.25;
  }
  return out;
}
