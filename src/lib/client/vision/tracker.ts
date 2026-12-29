// Turns intermittent detections into smooth, persistent individuals.
//  * every camera frame: optical flow moves each person's body points
//  * every network result: matched one-to-one, corrected for the network's latency
//  * appearance memory: the same individual keeps the same colour after leaving and returning
//  * identity: evidence accumulates over many sightings before (and after) a player is named
import { colorSimilarity, cosine, galleryScore, PublicPlayer } from "@/lib/game/rules";
import { Pyramid, track as flowPoint } from "./flow";
import { assign } from "./hungarian";
import type { Box, Detection, Mask } from "./protocol";

export const PALETTE = ["#ff2d55", "#00e5ff", "#39ff14", "#ffea00", "#ff00e6", "#ff8a00", "#8c6bff", "#00ffb3", "#3d8bff", "#ff9ecf", "#c6ff00", "#ff5a1f", "#7df9ff", "#d68bff"];

type Snapshot = { kpts: Float32Array; box: Box };
export type Track = {
  uid: number;
  person: number; // individual number, survives re-entry
  kpts: Float32Array;
  box: Box;
  history: Map<number, Snapshot>;
  outline: (Snapshot & { contour: Float32Array; at: number }) | null;
  detected: (Snapshot & { fid: number }) | null;
  born: number;
  seen: number; // last time the network confirmed this person
  hits: number;
  velocity: [number, number];
  emb: Float32Array | null;
  color: number[] | null;
  observed: number; // timestamp of the last appearance vector
  doubts: number;
  evidence: Map<number, number>;
  playerId?: number;
  match: number;
  /** Newest single sighting, used by the enrolment scanner. */
  sample: { emb: Float32Array; color: number[]; at: number } | null;
};

type Memory = { person: number; emb: Float32Array; color: number[] | null; evidence: Map<number, number>; at: number };

const centre = (b: Box): [number, number] => [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
export function iou(a: Box, b: Box) {
  const x = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  const y = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const inter = x * y;
  return inter / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter || 1);
}
const median = (v: number[]) => v.sort((a, b) => a - b)[v.length >> 1];

/** Keypoint similarity: 1 = identical pose in the identical place. */
function poseSimilarity(a: Float32Array, b: Float32Array, box: Box) {
  const scale = Math.max(0.03, box[3] - box[1]) * 0.12;
  let sum = 0, n = 0;
  for (let i = 0; i < 17; i++) {
    if (a[i * 3 + 2] < 0.5 || b[i * 3 + 2] < 0.5) continue;
    sum += Math.exp(-((a[i * 3] - b[i * 3]) ** 2 + (a[i * 3 + 1] - b[i * 3 + 1]) ** 2) / (2 * scale * scale));
    n++;
  }
  return n ? sum / n : 0;
}

export function createTracker() {
  let tracks: Track[] = [];
  let memory: Memory[] = [];
  let uid = 1, individuals = 1, fid = 0;
  let prev: Pyramid | null = null;
  const camera = new Map<number, [number, number]>(); // accumulated background motion per frame
  let pan: [number, number] = [0, 0];

  /** Optical flow from the previous camera frame to this one. */
  function step(next: Pyramid | null) {
    fid++;
    if (next && prev && next[0].w === prev[0].w && next[0].h === prev[0].h) {
      const { w, h } = next[0];
      const move = (x: number, y: number) => {
        if (x < 0 || y < 0 || x >= 1 || y >= 1) return null;
        const r = flowPoint(prev!, next, x * w, y * h);
        return r ? ([r[0] / w - x, r[1] / h - y] as const) : null;
      };

      // Camera motion, measured on the background.
      const bx: number[] = [], by: number[] = [];
      for (let i = 1; i <= 5; i++) {
        for (let j = 1; j <= 3; j++) {
          const x = i / 6, y = j / 4;
          if (tracks.some((t) => x > t.box[0] && x < t.box[2] && y > t.box[1] && y < t.box[3])) continue;
          const d = move(x, y);
          if (d) bx.push(d[0]), by.push(d[1]);
        }
      }
      const shift: [number, number] = bx.length >= 3 ? [median(bx), median(by)] : [0, 0];
      pan = [pan[0] + shift[0], pan[1] + shift[1]];

      const crowded = tracks.length > 4;
      for (const t of tracks) {
        const [x0, y0, x1, y1] = t.box;
        const points: { x: number; y: number; k: number }[] = [];
        for (let k = 0; k < 17; k++) {
          if (t.kpts[k * 3 + 2] > 0.5 && !(crowded && k > 0 && k < 5)) points.push({ x: t.kpts[k * 3], y: t.kpts[k * 3 + 1], k });
        }
        for (const [u, v] of [[0.4, 0.3], [0.6, 0.3], [0.5, 0.42], [0.45, 0.55], [0.55, 0.55], [0.5, 0.2]]) {
          points.push({ x: x0 + (x1 - x0) * u, y: y0 + (y1 - y0) * v, k: -1 });
        }
        const moved = points.map((p) => ({ ...p, d: move(p.x, p.y) }));
        const good = moved.filter((p) => p.d);
        let dx = shift[0] + t.velocity[0] * 0.8, dy = shift[1] + t.velocity[1] * 0.8, scale = 1;
        const [cx, cy] = centre(t.box);
        if (good.length >= 3) {
          dx = median(good.map((p) => p.d![0]));
          dy = median(good.map((p) => p.d![1]));
          const gx = good.reduce((s, p) => s + p.x, 0) / good.length, gy = good.reduce((s, p) => s + p.y, 0) / good.length;
          const ratios = good.flatMap((p) => {
            const before = Math.hypot(p.x - gx, p.y - gy);
            if (before < 0.02) return [];
            return [Math.hypot(p.x + p.d![0] - gx - dx, p.y + p.d![1] - gy - dy) / before];
          });
          if (ratios.length >= 4) scale = Math.max(0.96, Math.min(1.04, median(ratios)));
          t.velocity = [t.velocity[0] * 0.5 + (dx - shift[0]) * 0.5, t.velocity[1] * 0.5 + (dy - shift[1]) * 0.5];
        }
        const apply = (x: number, y: number): [number, number] => [cx + (x - cx) * scale + dx, cy + (y - cy) * scale + dy];
        const limit = (y1 - y0) * 0.1;
        const own = new Map(good.filter((p) => p.k >= 0).map((p) => [p.k, p.d!]));
        for (let k = 0; k < 17; k++) {
          const [ax, ay] = apply(t.kpts[k * 3], t.kpts[k * 3 + 1]);
          const d = own.get(k);
          // A limb may move on its own, but never far from the body's overall motion.
          const fx = d ? t.kpts[k * 3] + d[0] : ax, fy = d ? t.kpts[k * 3 + 1] + d[1] : ay;
          const ok = Math.hypot(fx - ax, fy - ay) < limit;
          t.kpts[k * 3] = ok ? fx : ax;
          t.kpts[k * 3 + 1] = ok ? fy : ay;
        }
        const a = apply(x0, y0), b = apply(x1, y1);
        t.box = [a[0], a[1], b[0], b[1]];
      }
    }
    prev = next;
    camera.set(fid, pan);
    camera.delete(fid - 90);
    for (const t of tracks) {
      t.history.set(fid, { kpts: t.kpts.slice(), box: [...t.box] });
      t.history.delete(fid - 90);
    }
    return fid;
  }

  /** Apply a network result computed from camera frame `at`. */
  function correct(at: number, dets: Detection[], now: number) {
    const past = tracks.map((t) => t.history.get(at) ?? { kpts: t.kpts, box: t.box });
    const cost = tracks.map((t, i) =>
      dets.map((d) => {
        const overlap = iou(past[i].box, d.box);
        const pose = poseSimilarity(past[i].kpts, d.kpts, d.box);
        const looks = t.emb && d.emb ? cosine(t.emb, d.emb) : null;
        const [ax, ay] = centre(past[i].box), [bx, by] = centre(d.box);
        const near = Math.hypot(ax - bx, ay - by) < 0.35;
        if (overlap < 0.12 && pose < 0.25 && !(looks !== null && looks > 0.75 && near)) return 10;
        return 1 - (overlap * 0.45 + pose * 0.35 + (looks === null ? 0.1 : Math.max(0, looks - 0.4) * 0.35));
      }),
    );
    const used = new Set<number>();
    for (const [i, j] of assign(cost)) {
      if (cost[i][j] >= 10) continue;
      used.add(j);
      update(tracks[i], past[i], dets[j], at, now);
    }

    const shift = camera.get(at), latest = camera.get(fid);
    const dx = shift && latest ? latest[0] - shift[0] : 0, dy = shift && latest ? latest[1] - shift[1] : 0;
    dets.forEach((d, j) => {
      // Weak detections may extend a track but never start one; nor may duplicates of a tracked body.
      if (used.has(j) || d.score < 0.45 || tracks.some((t) => iou(t.box, d.box) > 0.6)) return;
      const kpts = d.kpts.slice();
      for (let k = 0; k < 17; k++) (kpts[k * 3] += dx), (kpts[k * 3 + 1] += dy);
      const t: Track = {
        uid: uid++, person: individuals++, kpts, box: [d.box[0] + dx, d.box[1] + dy, d.box[2] + dx, d.box[3] + dy],
        history: new Map(), outline: null, detected: { kpts: d.kpts, box: d.box, fid: at }, born: now, seen: now, hits: 1,
        velocity: [0, 0], emb: null, color: null, observed: 0, doubts: 0, evidence: new Map(), match: 0, sample: null,
      };
      tracks.push(t);
      if (d.emb) observe(t, d, now);
    });
    prune(now);
  }

  function update(t: Track, past: Snapshot, d: Detection, at: number, now: number) {
    const [px, py] = centre(past.box), [cx, cy] = centre(t.box);
    const size = Math.max(0.05, d.box[3] - d.box[1]);
    const grow = (t.box[3] - t.box[1]) / Math.max(0.01, past.box[3] - past.box[1]);
    // Small disagreements are blended (no jitter); large ones snap (no lag).
    const gain = (error: number) => Math.max(0.4, Math.min(1, 0.4 + (error / size) * 7));
    for (let k = 0; k < 17; k++) {
      const x = d.kpts[k * 3], y = d.kpts[k * 3 + 1];
      const wasSeen = past.kpts[k * 3 + 2] > 0.5;
      const ex = x - past.kpts[k * 3], ey = y - past.kpts[k * 3 + 1];
      if (wasSeen) {
        const g = gain(Math.hypot(ex, ey));
        t.kpts[k * 3] += ex * g * grow;
        t.kpts[k * 3 + 1] += ey * g * grow;
      } else {
        t.kpts[k * 3] = x + cx - px;
        t.kpts[k * 3 + 1] = y + cy - py;
      }
      t.kpts[k * 3 + 2] = d.kpts[k * 3 + 2];
    }
    const next = t.box.map((v, i) => {
      const e = d.box[i] - past.box[i];
      return v + e * gain(Math.abs(e));
    }) as Box;
    t.box = next;
    t.detected = { kpts: d.kpts, box: d.box, fid: at };
    t.seen = now;
    t.hits++;
    // Crops of overlapping people mix two appearances, so they never update anyone's memory.
    const mixed = tracks.some((o) => o !== t && iou(o.box, t.box) > 0.25);
    if (d.emb && !mixed) observe(t, d, now);
  }

  function observe(t: Track, d: Detection, now: number) {
    const emb = d.emb!;
    t.observed = now;
    t.sample = d.color ? { emb, color: d.color, at: now } : t.sample;
    if (t.emb && cosine(t.emb, emb) < 0.5) {
      // Looks like somebody else: two people probably swapped places. Twice in a row → start over.
      if (++t.doubts < 2) return;
      t.emb = null;
      t.color = null;
      t.evidence.clear();
      t.playerId = undefined;
      t.person = individuals++;
      t.born = now;
    }
    t.doubts = 0;
    if (!t.emb) t.emb = emb.slice();
    else {
      let len = 0;
      for (let i = 0; i < emb.length; i++) {
        t.emb[i] = t.emb[i] * 0.8 + emb[i] * 0.2;
        len += t.emb[i] * t.emb[i];
      }
      len = Math.sqrt(len) || 1;
      for (let i = 0; i < emb.length; i++) t.emb[i] /= len;
    }
    if (d.color) t.color = t.color ? t.color.map((v, i) => v * 0.7 + d.color![i] * 0.3) : d.color;
    if (now - t.born < 2500) recall(t, now);
  }

  /** Has this newcomer been here before? */
  function recall(t: Track, now: number) {
    let best: Memory | null = null, score = 0.72;
    for (const m of memory) {
      if (tracks.some((o) => o !== t && o.person === m.person)) continue;
      const s = cosine(m.emb, t.emb!) * (m.color && t.color ? 0.75 + 0.25 * colorSimilarity(m.color, t.color) : 0.95);
      if (s > score) (score = s), (best = m);
    }
    if (!best) return;
    t.person = best.person;
    for (const [id, v] of best.evidence) t.evidence.set(id, Math.max(t.evidence.get(id) ?? 0, v * 0.9));
    memory = memory.filter((m) => m !== best);
    best = { ...best, at: now };
  }

  function prune(now: number) {
    tracks = tracks.filter((t) => {
      const [cx, cy] = centre(t.box);
      const inside = cx > -0.1 && cx < 1.1 && cy > -0.2 && cy < 1.2;
      const patience = t.hits < 3 ? 350 : 1400;
      if (inside && now - t.seen < patience) return true;
      if (t.emb) memory.push({ person: t.person, emb: t.emb, color: t.color, evidence: t.evidence, at: now });
      return false;
    });
    memory = memory.filter((m) => now - m.at < 300_000).slice(-60);
  }

  function masks(at: number, found: Mask[], now: number) {
    const candidates = tracks.filter((t) => t.detected?.fid === at);
    const cost = candidates.map((t) => found.map((m) => 1 - iou(t.detected!.box, m.box)));
    for (const [i, j] of assign(cost)) {
      if (cost[i][j] > 0.55) continue;
      const d = candidates[i].detected!;
      candidates[i].outline = { contour: found[j].contour, kpts: d.kpts, box: d.box, at: now };
    }
  }

  /** Names tracks after players of this room: best one-to-one assignment of accumulated evidence. */
  const scoredAt = new Map<number, string>();
  function identify(players: PublicPlayer[]) {
    const known = players.filter((p) => p.signature?.length);
    for (const t of tracks) {
      if (!t.emb) continue;
      const stamp = `${t.observed}:${known.map((p) => `${p.id}.${p.sigv}`).join()}`;
      if (scoredAt.get(t.uid) === stamp) continue;
      scoredAt.set(t.uid, stamp);
      for (const p of known) {
        const s = galleryScore({ emb: t.emb, color: t.color }, p.signature!);
        const old = t.evidence.get(p.id);
        t.evidence.set(p.id, old === undefined ? s : old * 0.7 + s * 0.3);
      }
    }
    const value = (t: Track, id: number) => (t.evidence.get(id) ?? 0) + (t.playerId === id ? 0.12 : 0);
    // One extra "nobody" column per track: a player must beat it to be assigned.
    const cost = tracks.map((t, i) => [...known.map((p) => -value(t, p.id)), ...tracks.map((_, j) => (i === j ? -0.55 : 0))]);
    const chosen = new Map<Track, number>();
    for (const [i, j] of assign(cost)) if (j < known.length && cost[i][j] < -0.55) chosen.set(tracks[i], known[j].id);
    for (const t of tracks) {
      const id = chosen.get(t);
      if (id !== undefined && id !== t.playerId) {
        const runnerUp = Math.max(0, ...known.filter((p) => p.id !== id).map((p) => t.evidence.get(p.id) ?? 0));
        if (t.evidence.get(id)! - runnerUp < 0.06) {
          t.playerId = undefined;
          continue;
        }
      }
      t.playerId = id;
      t.match = id === undefined ? 0 : t.evidence.get(id)!;
    }
    if (scoredAt.size > 300) scoredAt.clear();
  }

  return {
    step,
    correct,
    masks,
    identify,
    tracks: () => tracks,
    /** Which tracks most need a fresh appearance vector. */
    priority: () =>
      [...tracks]
        .sort((a, b) => (a.emb ? 1 : 0) - (b.emb ? 1 : 0) || (a.playerId ? 1 : 0) - (b.playerId ? 1 : 0) || a.observed - b.observed)
        .map((t) => t.history.get(fid)?.box ?? t.box),
    reset() {
      tracks = [];
      prev = null;
    },
  };
}
