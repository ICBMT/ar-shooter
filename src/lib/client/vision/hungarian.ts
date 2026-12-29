/** Optimal one-to-one assignment (minimum total cost). Returns [row, column] pairs. */
export function assign(cost: number[][]): [number, number][] {
  const rows = cost.length, cols = cost[0]?.length ?? 0;
  if (!rows || !cols) return [];
  if (rows > cols) return assign(cost[0].map((_, c) => cost.map((r) => r[c]))).map(([c, r]) => [r, c]);
  const u = new Array<number>(rows + 1).fill(0), v = new Array<number>(cols + 1).fill(0);
  const match = new Array<number>(cols + 1).fill(0), way = new Array<number>(cols + 1).fill(0);
  for (let i = 1; i <= rows; i++) {
    match[0] = i;
    let j0 = 0;
    const min = new Array<number>(cols + 1).fill(Infinity), used = new Array<boolean>(cols + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = match[j0];
      let delta = Infinity, j1 = 0;
      for (let j = 1; j <= cols; j++) {
        if (used[j]) continue;
        const cur = cost[i0 - 1][j - 1] - u[i0] - v[j];
        if (cur < min[j]) (min[j] = cur), (way[j] = j0);
        if (min[j] < delta) (delta = min[j]), (j1 = j);
      }
      for (let j = 0; j <= cols; j++) {
        if (used[j]) (u[match[j]] += delta), (v[j] -= delta);
        else min[j] -= delta;
      }
      j0 = j1;
    } while (match[j0] !== 0);
    do {
      match[j0] = match[way[j0]];
      j0 = way[j0];
    } while (j0);
  }
  const out: [number, number][] = [];
  for (let j = 1; j <= cols; j++) if (match[j]) out.push([match[j] - 1, j - 1]);
  return out;
}
