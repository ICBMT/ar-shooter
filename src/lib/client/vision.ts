// On-device person tracking. Networks run in a worker; optical flow and the tracker run here every frame.
import InferenceWorker from "./vision/worker?worker&inline";
import { asset } from "./device";
import { pyramid } from "./vision/flow";
import { createTracker, PALETTE, Track } from "./vision/tracker";
import { traceContour } from "./vision/contour";
import type { FromWorker, ToWorker } from "./vision/protocol";
import type { PublicPlayer, Zone } from "@/lib/game/rules";

export type Pt = { x: number; y: number; v: number };
export type Person = {
  points: Pt[]; // body landmarks (MediaPipe-style numbering), normalised to the video frame
  box: { x0: number; y0: number; x1: number; y1: number };
  contour: Float32Array | null; // silhouette outline x,y pairs, normalised
  visible: number; // 0..1 share of the body currently visible
  parts: { head: boolean; torso: boolean; arms: boolean; legs: boolean };
  posture: string;
  distance: number; // metres, estimate
  playerId?: number;
  match: number;
  individual: number;
  color: string; // this individual's neon colour
  alpha: number; // fades while the tracker is coasting
  sample: Track["sample"];
};

// ---------------- shared worker (models load once, then stay warm) ----------------
type Listener = (msg: FromWorker) => void;
const STALL_MS = 45_000; // this long without a word from the worker means it is stuck
let worker: Worker | null = null;
let ready: Promise<string> | null = null;
let listener: Listener | null = null;
let status: (message: string) => void = () => {};
let lastStatus = "";
let lastMessage = 0;
let safeMode = false;
let failure = "";

const report = (message: string) => {
  lastStatus = message;
  status(message);
};

/** One attempt at starting the networks. Rejects on an error or when loading stops making progress. */
function start(safe: boolean) {
  return new Promise<string>((resolve, reject) => {
    const current = new InferenceWorker();
    worker = current;
    let loaded = false;
    lastMessage = performance.now();
    let tick = lastMessage;
    const watchdog = setInterval(() => {
      // A locked or backgrounded phone pauses everything; that time does not count as being stuck.
      if (performance.now() - tick > 5000) lastMessage = performance.now();
      tick = performance.now();
      if (performance.now() - lastMessage > STALL_MS) fail(`Loading got stuck at "${lastStatus}"`);
    }, 1000);
    const fail = (message: string) => {
      clearInterval(watchdog);
      current.terminate();
      if (worker === current) worker = null;
      if (!loaded) reject(new Error(message));
      else recover(message);
    };
    current.onmessage = (e: MessageEvent<FromWorker>) => {
      const msg = e.data;
      lastMessage = performance.now();
      if (msg.type === "status") report(msg.message);
      else if (msg.type === "ready") {
        loaded = true;
        clearInterval(watchdog);
        resolve(msg.backend === "webgpu" ? "GPU" : `CPU ×${msg.threads}`);
      } else if (msg.type === "error") fail(msg.message);
      else listener?.(msg);
    };
    current.onerror = (e) => fail(e.message || "Body tracker crashed");
    const threads = !safe && window.crossOriginIsolated ? Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 4) - 1)) : 1;
    current.postMessage({ type: "init", base: new URL(asset("ai/x"), window.location.href).href.replace(/ai\/x$/, ""), threads, safe } satisfies ToWorker);
  });
}

/** The engine failed while running: fall back to safe mode once, then give up with a message. */
function recover(message: string) {
  worker?.terminate();
  worker = null;
  ready = null;
  if (safeMode) {
    failure = message;
    return;
  }
  safeMode = true;
  void loadVision().catch(() => {});
}

/** Player's choice when the graphics engine runs but sees nobody: restart on the processor. */
export function switchToProcessor() {
  safeMode = true;
  worker?.terminate();
  worker = null;
  ready = null;
}

export function loadVision(onStatus?: (message: string) => void): Promise<string> {
  if (onStatus) {
    status = onStatus;
    // The lobby starts loading early; a screen opened later still needs to see where things stand.
    if (ready && lastStatus) onStatus(lastStatus);
  }
  if (!ready) {
    failure = "";
    const attempt = (async () => {
      if (typeof OffscreenCanvas === "undefined") throw new Error("This browser is too old for body tracking (update iOS / Android).");
      try {
        return await start(safeMode);
      } catch (e) {
        if (safeMode) throw e;
        console.warn("AI start failed, retrying in safe mode", e);
        safeMode = true;
        report("Retrying in safe mode…");
        return start(true);
      }
    })();
    ready = attempt;
    attempt.catch((e: Error) => {
      failure = e.message;
      safeMode = false; // both engines failed (e.g. network): a later retry starts fresh
      if (ready === attempt) ready = null;
    });
  }
  return ready;
}

export type Vision = ReturnType<typeof createVision>;

/** One tracking session for one camera. Call `update` every animation frame. */
export function createVision() {
  const tracker = createTracker();
  const small = document.createElement("canvas");
  const g = small.getContext("2d", { willReadFrequently: true })!;
  const colors = new Map<number, string>(); // individual → colour, for people who are not players
  let lastTime = -1, fid = 0, busy = 0, aspect = 16 / 9, focal = 1.37;
  let rate = 0, lastResult = 0;
  let engine: Worker | null = null; // the worker that holds the frame in flight
  let loaded = false;
  let lastSend = 0;

  const watch = () => {
    loaded = false;
    void loadVision().then(() => (loaded = true)).catch(() => {});
  };
  watch();

  listener = (msg) => {
    const now = performance.now();
    if (msg.type === "result") {
      tracker.correct(msg.id, msg.dets, now);
      if (lastResult) rate = rate * 0.8 + (1000 / (now - lastResult)) * 0.2;
      lastResult = now;
    } else if (msg.type === "masks") tracker.masks(msg.id, msg.masks, now);
    else if (msg.type === "idle") busy = 0;
  };

  function send(video: HTMLVideoElement, now: number, wantMasks: boolean) {
    if (!worker) return;
    if (now - lastSend > 2000 && busy) busy = now; // just resumed from the background
    lastSend = now;
    if (engine !== worker) {
      // First frame, or the engine was restarted: wait for it to report ready.
      engine = worker;
      busy = 0;
      watch();
    }
    if (!loaded) return;
    if (busy) {
      if (now - Math.max(busy, lastMessage) > 20_000) recover("Body tracking stopped responding");
      return;
    }
    busy = now;
    const id = fid, priority = tracker.priority(), target = worker;
    createImageBitmap(video)
      .then((bitmap) => target.postMessage({ type: "frame", id, bitmap, wantMasks, priority } satisfies ToWorker, [bitmap]))
      .catch(() => (busy = 0));
  }

  /** Stable colour per player (identical on every phone); everyone else gets an unused one. */
  function colorFor(t: Track, players: PublicPlayer[], taken: Set<string>) {
    const index = players.findIndex((p) => p.id === t.playerId);
    if (index >= 0) return PALETTE[index % PALETTE.length];
    const reserved = new Set(players.map((_, i) => PALETTE[i % PALETTE.length]));
    let color = colors.get(t.person);
    if (!color || taken.has(color) || reserved.has(color)) {
      const free = PALETTE.filter((c) => !taken.has(c) && !reserved.has(c));
      color = free.length ? free[t.person % free.length] : PALETTE[t.person % PALETTE.length];
      colors.set(t.person, color);
    }
    return color;
  }

  return {
    /** Set once body tracking has given up for good. */
    error: () => failure,
    /** Network passes per second, for the on-screen diagnostics. */
    rate: () => (performance.now() - lastResult < 2000 ? rate : 0),
    /**
     * @param players every player in the room (sorted order decides colours)
     * @param candidates the ones this camera could see
     */
    update(video: HTMLVideoElement, players: PublicPlayer[], candidates: PublicPlayer[], wantMasks = true): Person[] {
      if (!video.videoWidth || video.readyState < 2) return [];
      const now = performance.now();
      if (video.currentTime !== lastTime) {
        lastTime = video.currentTime;
        aspect = video.videoWidth / video.videoHeight;
        focal = 0.77 * (Math.max(video.videoWidth, video.videoHeight) / video.videoHeight);
        const k = 320 / Math.max(video.videoWidth, video.videoHeight);
        const w = Math.round(video.videoWidth * k), h = Math.round(video.videoHeight * k);
        if (small.width !== w || small.height !== h) (small.width = w), (small.height = h);
        g.drawImage(video, 0, 0, w, h);
        fid = tracker.step(pyramid(g.getImageData(0, 0, w, h).data, w, h));
        send(video, now, wantMasks);
      }
      tracker.identify(candidates);
      const taken = new Set<string>();
      return tracker
        .tracks()
        .filter((t) => t.hits >= 2 || now - t.born < 400)
        .map((t) => {
          const person = describe(landmarks(t), aspect, focal);
          person.box = { x0: t.box[0], y0: t.box[1], x1: t.box[2], y1: t.box[3] };
          person.contour = t.outline && now - t.outline.at < 5000 ? warp(t) : skeletonContour(t, aspect);
          person.playerId = t.playerId;
          person.match = t.match;
          person.individual = t.person;
          person.color = colorFor(t, players, taken);
          taken.add(person.color);
          person.alpha = Math.max(0.15, Math.min(1, 1 - (now - t.seen - 350) / 900));
          person.sample = t.sample;
          return person;
        });
    },
    reset: () => tracker.reset(),
    close() {
      listener = null;
    },
  };
}

// COCO (17) → the landmark numbering used by the armour and hit-zone code.
const MAP: [number, number][] = [[2, 1], [5, 2], [7, 3], [8, 4], [11, 5], [12, 6], [13, 7], [14, 8], [15, 9], [16, 10], [23, 11], [24, 12], [25, 13], [26, 14], [27, 15], [28, 16]];

function landmarks(t: Track): Pt[] {
  const at = (i: number): Pt => ({ x: t.kpts[i * 3], y: t.kpts[i * 3 + 1], v: t.kpts[i * 3 + 2] });
  const points: Pt[] = Array.from({ length: 33 }, () => ({ x: 0, y: 0, v: 0 }));
  for (const [to, from] of MAP) points[to] = at(from);
  // Head: the nose, or the middle of the ears when seen from behind.
  const nose = at(0), l = at(3), r = at(4);
  points[0] = nose.v > 0.5 ? nose : l.v > 0.3 && r.v > 0.3 ? { x: (l.x + r.x) / 2, y: (l.y + r.y) / 2, v: (l.v + r.v) / 2 } : l.v > r.v ? l : r;
  return points;
}

/** Moves the last silhouette along with the body points, so it bends with the person between passes. */
function warp(t: Track) {
  const { contour, kpts: ref, box } = t.outline!;
  const sx = (t.box[2] - t.box[0]) / Math.max(0.001, box[2] - box[0]);
  const sy = (t.box[3] - t.box[1]) / Math.max(0.001, box[3] - box[1]);
  const mapX = (x: number) => t.box[0] + (x - box[0]) * sx;
  const mapY = (y: number) => t.box[1] + (y - box[1]) * sy;
  const moves: [number, number, number, number][] = [];
  for (let k = 0; k < 17; k++) {
    if (ref[k * 3 + 2] < 0.5) continue;
    moves.push([ref[k * 3], ref[k * 3 + 1], t.kpts[k * 3] - mapX(ref[k * 3]), t.kpts[k * 3 + 1] - mapY(ref[k * 3 + 1])]);
  }
  const reach = ((box[3] - box[1]) * 0.09) ** 2;
  const out = new Float32Array(contour.length);
  for (let i = 0; i < contour.length; i += 2) {
    const x = contour[i], y = contour[i + 1];
    let dx = 0, dy = 0, total = 0.15;
    for (const [px, py, mx, my] of moves) {
      const w = reach / ((x - px) ** 2 + (y - py) ** 2 + reach * 0.25);
      const w2 = w * w;
      dx += mx * w2;
      dy += my * w2;
      total += w2;
    }
    out[i] = mapX(x) + dx / total;
    out[i + 1] = mapY(y) + dy / total;
  }
  return out;
}

/** Body outline built from the joints alone, used until (or unless) a pixel silhouette arrives. */
function skeletonContour(t: Track, aspect: number) {
  const [x0, y0, x1, y1] = t.box;
  const w = 40, h = 72;
  const bw = Math.max(0.01, x1 - x0) * aspect, bh = Math.max(0.01, y1 - y0);
  const P = (i: number) => ({ x: ((t.kpts[i * 3] - x0) * aspect) / bw * w, y: ((t.kpts[i * 3 + 1] - y0) / bh) * h, v: t.kpts[i * 3 + 2] });
  const unit = Math.min(w / bw, h / bh); // isotropic body unit in grid cells
  const l = P(5), r = P(6), lh = P(11), rh = P(12);
  if (l.v < 0.3 && r.v < 0.3) return null;
  const torso = Math.hypot((l.x + r.x - lh.x - rh.x) / 2, (l.y + r.y - lh.y - rh.y) / 2) || h * 0.3;
  const thick = Math.max(1.6, Math.min(torso * 0.17, unit * bh * 0.07));
  type Q = { x: number; y: number; v: number };
  const capsules: [Q, Q, number][] = [];
  const add = (a: Q, b: Q, r_: number) => a.v > 0.35 && b.v > 0.35 && capsules.push([a, b, r_]);
  const mid = (a: Q, b: Q) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, v: Math.min(a.v, b.v) });
  add(mid(l, r), mid(lh, rh), thick * 2.1);
  add(l, r, thick * 1.1);
  add(l, lh, thick * 1.2);
  add(r, rh, thick * 1.2);
  add(lh, rh, thick * 1.2);
  for (const [a, b] of [[5, 7], [7, 9], [6, 8], [8, 10]]) add(P(a), P(b), thick * 0.75);
  for (const [a, b] of [[11, 13], [13, 15], [12, 14], [14, 16]]) add(P(a), P(b), thick);
  const nose = P(0), ears = mid(P(3), P(4));
  const head = nose.v > 0.5 ? nose : ears.v > 0.3 ? ears : P(3).v > P(4).v ? P(3) : P(4);
  add(head, head, thick * 1.5);
  add(head, mid(l, r), thick * 0.7);

  const grid = new Float32Array(w * h).fill(-1);
  for (const [a, b, radius] of capsules) {
    const dx = b.x - a.x, dy = b.y - a.y, len = dx * dx + dy * dy || 1;
    const minX = Math.max(0, Math.floor(Math.min(a.x, b.x) - radius - 1)), maxX = Math.min(w - 1, Math.ceil(Math.max(a.x, b.x) + radius + 1));
    const minY = Math.max(0, Math.floor(Math.min(a.y, b.y) - radius - 1)), maxY = Math.min(h - 1, Math.ceil(Math.max(a.y, b.y) + radius + 1));
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const s = Math.max(0, Math.min(1, ((x + 0.5 - a.x) * dx + (y + 0.5 - a.y) * dy) / len));
        const v = radius - Math.hypot(x + 0.5 - a.x - dx * s, y + 0.5 - a.y - dy * s);
        const i = y * w + x;
        if (v > grid[i]) grid[i] = v;
      }
    }
  }
  const contour = traceContour(grid, w, h, 72);
  if (!contour) return null;
  for (let i = 0; i < contour.length; i += 2) {
    contour[i] = x0 + ((contour[i] / w) * bw) / aspect;
    contour[i + 1] = y0 + (contour[i + 1] / h) * bh;
  }
  return contour;
}

const inFrame = (p: Pt) => p.v > 0.5 && p.x > 0 && p.x < 1 && p.y > 0 && p.y < 1;

/** @param focal focal length in units of frame height (defaults suit a 16:9 phone camera). */
export function describe(points: Pt[], aspect: number, focal = 1.37): Person {
  const seen = points.filter(inFrame);
  const xs = (seen.length ? seen : points).map((p) => p.x);
  const ys = (seen.length ? seen : points).map((p) => p.y);
  const any = (ids: number[]) => ids.filter((i) => inFrame(points[i])).length >= Math.ceil(ids.length / 2);
  const parts = { head: any([0, 2, 5]), torso: any([11, 12, 23, 24]), arms: any([13, 14, 15, 16]), legs: any([25, 26, 27, 28]) };
  const key = [0, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28];
  const visible = key.filter((i) => inFrame(points[i])).length / key.length;

  const mid = (a: number, b: number) => ({ x: (points[a].x + points[b].x) / 2, y: (points[a].y + points[b].y) / 2 });
  const sh = mid(11, 12), hip = mid(23, 24), knee = mid(25, 26);
  const torsoLen = Math.hypot((sh.x - hip.x) * aspect, sh.y - hip.y);
  const shoulderW = Math.hypot((points[11].x - points[12].x) * aspect, points[11].y - points[12].y);
  const size = Math.max(torsoLen, shoulderW * 1.3, 0.01);
  const distance = Math.min(60, (0.5 * focal) / size); // a torso is about half a metre

  let posture = "STANDING";
  if (Math.abs((sh.x - hip.x) * aspect) > Math.abs(sh.y - hip.y)) posture = "PRONE";
  else if (parts.legs && Math.abs(knee.y - hip.y) < torsoLen * 0.45) posture = "CROUCHING";
  const facing = shoulderW < torsoLen * 0.35 ? "SIDE" : points[11].x > points[12].x ? "FRONT" : "BACK";
  posture += ` · ${facing}`;

  return {
    points,
    box: { x0: Math.min(...xs), y0: Math.min(...ys) - 0.04, x1: Math.max(...xs), y1: Math.max(...ys) },
    contour: null,
    visible,
    parts,
    posture,
    distance,
    match: 0,
    individual: 0,
    color: "#9ca3af",
    alpha: 1,
    sample: null,
  };
}

function inside(contour: Float32Array, x: number, y: number) {
  let hit = false;
  for (let i = 0, j = contour.length - 2; i < contour.length; j = i, i += 2) {
    if (contour[i + 1] > y !== contour[j + 1] > y && x < ((contour[j] - contour[i]) * (y - contour[i + 1])) / (contour[j + 1] - contour[i + 1]) + contour[i]) hit = !hit;
  }
  return hit;
}

/** Which body zone (if any) lies under a normalised video coordinate. */
export function zoneAt(person: Person, x: number, y: number, aspect: number): Zone | null {
  const p = person.points;
  const px = x * aspect;
  const seg = (a: { x: number; y: number }, b: { x: number; y: number }) => {
    const ax = a.x * aspect, bx = b.x * aspect;
    const dx = bx - ax, dy = b.y - a.y;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (y - a.y) * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(px - ax - dx * t, y - a.y - dy * t);
  };
  const sh = { x: (p[11].x + p[12].x) / 2, y: (p[11].y + p[12].y) / 2 };
  const hip = { x: (p[23].x + p[24].x) / 2, y: (p[23].y + p[24].y) / 2 };
  const scale = Math.max(Math.hypot((sh.x - hip.x) * aspect, sh.y - hip.y), Math.hypot((p[11].x - p[12].x) * aspect, p[11].y - p[12].y), 0.02);
  if (p[0].v > 0.4 && Math.hypot(px - p[0].x * aspect, y - p[0].y) < scale * 0.27) return "head";
  if (seg(sh, hip) < scale * 0.42) return "torso";
  const limbs = [[11, 13], [13, 15], [12, 14], [14, 16], [23, 25], [25, 27], [24, 26], [26, 28]];
  if (limbs.some(([a, b]) => p[a].v > 0.4 && p[b].v > 0.4 && seg(p[a], p[b]) < scale * 0.17)) return "limb";
  // Anywhere else inside the silhouette (side views, raised arms, loose clothing) still counts.
  return person.contour && inside(person.contour, x, y) ? "limb" : null;
}
