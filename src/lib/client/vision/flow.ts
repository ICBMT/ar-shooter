// Pyramidal Lucas–Kanade optical flow. It follows body points on every camera frame, so outlines stay
// glued to people between neural-network passes (and while the phone is swinging around).

export type Level = { data: Float32Array; w: number; h: number };
export type Pyramid = Level[];

export function pyramid(rgba: Uint8ClampedArray, w: number, h: number, levels = 4): Pyramid {
  const base = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) base[i] = rgba[i * 4] * 0.299 + rgba[i * 4 + 1] * 0.587 + rgba[i * 4 + 2] * 0.114;
  const out: Pyramid = [{ data: base, w, h }];
  for (let l = 1; l < levels; l++) {
    const p = out[l - 1];
    const nw = p.w >> 1, nh = p.h >> 1;
    const data = new Float32Array(nw * nh);
    for (let y = 0; y < nh; y++) {
      for (let x = 0; x < nw; x++) {
        const i = 2 * y * p.w + 2 * x;
        data[y * nw + x] = (p.data[i] + p.data[i + 1] + p.data[i + p.w] + p.data[i + p.w + 1]) / 4;
      }
    }
    out.push({ data, w: nw, h: nh });
  }
  return out;
}

const R = 4; // 9×9 window
const N = (2 * R + 1) ** 2;
const tpl = new Float32Array(N), gx = new Float32Array(N), gy = new Float32Array(N);

function sample(img: Level, x: number, y: number) {
  const cx = x < 0 ? 0 : x > img.w - 1.001 ? img.w - 1.001 : x;
  const cy = y < 0 ? 0 : y > img.h - 1.001 ? img.h - 1.001 : y;
  const ix = cx | 0, iy = cy | 0, fx = cx - ix, fy = cy - iy;
  const i = iy * img.w + ix, d = img.data;
  return (d[i] * (1 - fx) + d[i + 1] * fx) * (1 - fy) + (d[i + img.w] * (1 - fx) + d[i + img.w + 1] * fx) * fy;
}

/** Where did the point (x, y) of `prev` move to in `next`? Returns null when the answer is unreliable. */
function trackOne(prev: Pyramid, next: Pyramid, x: number, y: number): [number, number] | null {
  let dx = 0, dy = 0, error = 0;
  for (let l = prev.length - 1; l >= 0; l--) {
    const a = prev[l], b = next[l];
    const px = x / (1 << l), py = y / (1 << l);
    let xx = 0, xy = 0, yy = 0;
    for (let j = -R, k = 0; j <= R; j++) {
      for (let i = -R; i <= R; i++, k++) {
        tpl[k] = sample(a, px + i, py + j);
        const ix = (sample(a, px + i + 1, py + j) - sample(a, px + i - 1, py + j)) / 2;
        const iy = (sample(a, px + i, py + j + 1) - sample(a, px + i, py + j - 1)) / 2;
        gx[k] = ix;
        gy[k] = iy;
        xx += ix * ix;
        xy += ix * iy;
        yy += iy * iy;
      }
    }
    const det = xx * yy - xy * xy;
    const minEigen = (xx + yy - Math.sqrt((xx - yy) ** 2 + 4 * xy * xy)) / (2 * N);
    if (minEigen > 1 && det > 1e-6) {
      for (let it = 0; it < 8; it++) {
        let bx = 0, by = 0;
        error = 0;
        for (let j = -R, k = 0; j <= R; j++) {
          for (let i = -R; i <= R; i++, k++) {
            const diff = tpl[k] - sample(b, px + dx + i, py + dy + j);
            bx += diff * gx[k];
            by += diff * gy[k];
            error += Math.abs(diff);
          }
        }
        const ux = (yy * bx - xy * by) / det, uy = (xx * by - xy * bx) / det;
        dx += ux;
        dy += uy;
        if (ux * ux + uy * uy < 0.002) break;
      }
    } else if (l === 0) return null; // flat, textureless patch
    if (l > 0) {
      dx *= 2;
      dy *= 2;
    }
  }
  const nx = x + dx, ny = y + dy;
  if (nx < 0 || ny < 0 || nx >= next[0].w || ny >= next[0].h || error / N > 28) return null;
  return [nx, ny];
}

/** Forward-backward checked tracking: a point is kept only if tracking it back lands where it started. */
export function track(prev: Pyramid, next: Pyramid, x: number, y: number): [number, number] | null {
  const there = trackOne(prev, next, x, y);
  if (!there) return null;
  const back = trackOne(next, prev, there[0], there[1]);
  return back && Math.hypot(back[0] - x, back[1] - y) < 1.2 ? there : null;
}
