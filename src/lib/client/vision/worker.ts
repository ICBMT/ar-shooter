// Inference runs here, off the main thread, so the game never stutters while the networks think.
//   YOLO11n-pose  → every person, any angle, with 17 body points
//   YOLO11n-seg   → pixel silhouettes for the neon outlines
//   OSNet x0.25   → appearance vector used to tell individuals apart
import { traceContour } from "./contour";
import { download } from "./download";
import type { Box, Detection, FromWorker, Mask, ToWorker } from "./protocol";

/* eslint-disable @typescript-eslint/no-explicit-any */
declare const importScripts: (url: string) => void;
const scope = self as unknown as {
  ort: any;
  postMessage(msg: FromWorker, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent<ToWorker>) => void) | null;
};

// Keep in step with SIZES in scripts/fetch-assets.mjs
const SIZES = { hi: { w: 640, h: 384 }, lo: { w: 448, h: 256 } };
type Size = keyof typeof SIZES;

let ort: any;
let base = "";
let backend: "webgpu" | "wasm" = "wasm";
let size: Size = "hi";
let average = 0; // smoothed pose inference time
let frames = 0;
let switchedAt = 0;
const sessions = new Map<string, Promise<any>>();

const canvas = () => {
  const c = new OffscreenCanvas(2, 2);
  return { c, g: c.getContext("2d", { willReadFrequently: true })! };
};
const source = canvas(), input = canvas(), crop = canvas();

const status = (message: string) => scope.postMessage({ type: "status", message });
const fetchFile = (path: string, label: string) => {
  status(`${label}…`);
  return download(`${base}${path}`, (amount) => status(`${label}… ${amount}`));
};

function session(name: string) {
  let s = sessions.get(name);
  if (!s) {
    const kind = name.startsWith("pose") ? "person tracker" : name.startsWith("seg") ? "outline model" : "identity model";
    s = fetchFile(`ai/${name}.onnx`, `Loading ${kind}`).then((model) => {
      status(`Starting ${kind}…`);
      return ort.InferenceSession.create(model, {
        executionProviders: backend === "webgpu" ? ["webgpu", "wasm"] : ["wasm"],
        graphOptimizationLevel: "all",
      });
    });
    sessions.set(name, s!);
    s!.catch(() => sessions.delete(name));
  }
  return s!;
}

/**
 * Loads ONNX Runtime from memory. Its helper threads are started from the runtime script's own address,
 * and browsers refuse to start a worker from a LAN address with a self-signed certificate (the runtime
 * then waits for ever). A blob: address needs no second request, so it works everywhere.
 */
async function loadRuntime(threads: number) {
  importScripts(`${base}ort/ort.${backend === "webgpu" ? "webgpu" : "wasm"}.min.js`);
  ort = scope.ort;
  const stem = `ort/ort-wasm-simd-threaded${backend === "webgpu" ? ".asyncify" : ""}`;
  const script = await fetchFile(`${stem}.mjs`, "Loading AI runtime");
  const wasm = await fetchFile(`${stem}.wasm`, "Loading AI runtime");
  ort.env.wasm.wasmPaths = { mjs: URL.createObjectURL(new Blob([script as BlobPart], { type: "text/javascript" })) };
  ort.env.wasm.wasmBinary = wasm;
  ort.env.wasm.numThreads = threads;
  ort.env.logLevel = "error";
}

/** `safe` is the fallback after a failed or stalled start: processor only, one core. */
async function init(baseUrl: string, threads: number, safe: boolean) {
  base = baseUrl;
  const gpu = safe ? null : (navigator as any).gpu;
  const adapter = gpu ? await gpu.requestAdapter({ powerPreference: "high-performance" }).catch(() => null) : null;
  backend = adapter && !adapter.isFallbackAdapter && !adapter.info?.isFallbackAdapter ? "webgpu" : "wasm";
  await loadRuntime(threads);

  const warm = async () => {
    const { w, h } = SIZES[size];
    const s = await session(`pose-${size}`);
    const blank = () => new ort.Tensor("float32", new Float32Array(3 * w * h), [1, 3, h, w]);
    await s.run({ images: blank() });
    const reid = await session("reid");
    await reid.run({ [reid.inputNames[0]]: new ort.Tensor("float32", new Float32Array(3 * 256 * 128), [1, 3, 256, 128]) });
    const t = performance.now();
    await s.run({ images: blank() });
    average = performance.now() - t;
  };
  try {
    await warm();
  } catch (e) {
    if (backend !== "webgpu") throw e;
    console.warn("WebGPU failed, using WebAssembly", e);
    backend = "wasm";
    sessions.clear();
    await warm();
  }
  if (average > 110) {
    size = "lo";
    await warm();
  }
  // Fetched now rather than on the first sighting, which would freeze tracking during the download.
  // Outlines are optional (the body points give a fallback), so a failure here is not fatal.
  await session(`seg-${size}`).catch((e) => console.warn(e));
  scope.postMessage({ type: "ready", backend, threads });
}

/** Draws the frame letter-boxed into the network input and returns the NCHW tensor. */
function prepare(width: number, height: number) {
  const { w, h } = SIZES[size];
  const k = Math.min(w / width, h / height);
  const dw = Math.round(width * k), dh = Math.round(height * k);
  const px = (w - dw) >> 1, py = (h - dh) >> 1;
  input.c.width = w;
  input.c.height = h;
  input.g.fillStyle = "rgb(114,114,114)";
  input.g.fillRect(0, 0, w, h);
  input.g.drawImage(source.c, px, py, dw, dh);
  const rgba = input.g.getImageData(0, 0, w, h).data;
  const n = w * h;
  const data = new Float32Array(n * 3);
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    data[i] = rgba[j] / 255;
    data[n + i] = rgba[j + 1] / 255;
    data[2 * n + i] = rgba[j + 2] / 255;
  }
  // Network pixel → normalised frame coordinate.
  const fx = (x: number) => (x - px) / dw;
  const fy = (y: number) => (y - py) / dh;
  return { tensor: new ort.Tensor("float32", data, [1, 3, h, w]), fx, fy, rgba, w, h };
}

const iou = (a: Box, b: Box) => {
  const x = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  const y = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const inter = x * y;
  return inter / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter || 1);
};

/** Candidate boxes above `threshold`, overlapping duplicates removed. */
function select(data: Float32Array, anchors: number, threshold: number, f: ReturnType<typeof prepare>) {
  const found: { i: number; score: number; box: Box }[] = [];
  for (let i = 0; i < anchors; i++) {
    const score = data[4 * anchors + i]; // class 0 = person
    if (score < threshold) continue;
    const cx = data[i], cy = data[anchors + i], w = data[2 * anchors + i] / 2, h = data[3 * anchors + i] / 2;
    found.push({ i, score, box: [f.fx(cx - w), f.fy(cy - h), f.fx(cx + w), f.fy(cy + h)] });
  }
  found.sort((a, b) => b.score - a.score);
  const kept: typeof found = [];
  for (const d of found) {
    if (kept.length >= 16) break;
    if (!kept.some((k) => iou(k.box, d.box) > 0.65)) kept.push(d);
  }
  return kept;
}

/** Hue / brightness histograms of the torso and legs, white-balanced so indoor and outdoor light agree. */
function colors(kpts: Float32Array, rgba: Uint8ClampedArray, w: number, h: number, gains: number[], toInput: (x: number, y: number) => [number, number]) {
  const point = (i: number) => ({ x: kpts[i * 3], y: kpts[i * 3 + 1], v: kpts[i * 3 + 2] });
  const region = (ids: number[]) => {
    const hist = new Array<number>(16).fill(0);
    const [a, b, c, d] = ids.map(point); // top-left, top-right, bottom-right, bottom-left
    if (a.v < 0.35 && b.v < 0.35) return { hist, n: 0 };
    let n = 0;
    for (let i = 0; i <= 16; i++) {
      for (let j = 1; j < 18; j++) {
        const u = 0.15 + (i / 16) * 0.7, t = j / 18;
        const x = (a.x + (b.x - a.x) * u) * (1 - t) + (d.x + (c.x - d.x) * u) * t;
        const y = (a.y + (b.y - a.y) * u) * (1 - t) + (d.y + (c.y - d.y) * u) * t;
        if (x < 0 || x >= 1 || y < 0 || y >= 1) continue;
        const [ix, iy] = toInput(x, y);
        if (ix < 0 || iy < 0 || ix >= w || iy >= h) continue;
        const o = (iy * w + ix) * 4;
        const r = Math.min(1, (rgba[o] / 255) * gains[0]), g = Math.min(1, (rgba[o + 1] / 255) * gains[1]), bl = Math.min(1, (rgba[o + 2] / 255) * gains[2]);
        const max = Math.max(r, g, bl), diff = max - Math.min(r, g, bl);
        if (diff < 0.12 || max < 0.15) hist[12 + Math.min(3, Math.floor(max * 4))]++;
        else {
          let hue = max === r ? (g - bl) / diff : max === g ? 2 + (bl - r) / diff : 4 + (r - g) / diff;
          hue = (hue + 6) % 6;
          hist[Math.floor(hue * 2 + 0.5) % 12]++;
        }
        n++;
      }
    }
    return { hist: hist.map((v) => (n ? Math.round((v / n) * 1000) / 1000 : 0)), n };
  };
  const torso = region([5, 6, 12, 11]);
  if (torso.n < 60) return null;
  const legs = region([11, 12, 14, 13]);
  return [...torso.hist, ...(legs.n > 50 ? legs.hist : torso.hist)];
}

function whiteBalance(rgba: Uint8ClampedArray) {
  const sum = [0, 0, 0];
  for (let i = 0; i < rgba.length; i += 4 * 97) for (let c = 0; c < 3; c++) sum[c] += rgba[i + c];
  const grey = (sum[0] + sum[1] + sum[2]) / 3;
  // Only a partial correction: a scene can legitimately be mostly one colour.
  return sum.map((s) => Math.max(0.8, Math.min(1.25, Math.sqrt(grey / (s || 1)))));
}

async function embed(box: Box) {
  const { width, height } = source.c;
  crop.c.width = 128;
  crop.c.height = 256;
  const x = Math.max(0, box[0] * width), y = Math.max(0, box[1] * height);
  const w = Math.min(width, box[2] * width) - x, h = Math.min(height, box[3] * height) - y;
  if (w < 12 || h < 28) return null;
  crop.g.drawImage(source.c, x, y, w, h, 0, 0, 128, 256);
  const rgba = crop.g.getImageData(0, 0, 128, 256).data;
  const n = 128 * 256;
  const data = new Float32Array(n * 3);
  const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
  for (let c = 0; c < 3; c++) for (let i = 0; i < n; i++) data[c * n + i] = (rgba[i * 4 + c] / 255 - mean[c]) / std[c];
  const s = await session("reid");
  const out = (await s.run({ [s.inputNames[0]]: new ort.Tensor("float32", data, [1, 3, 256, 128]) }))[s.outputNames[0]];
  const v = Float32Array.from(out.data as Float32Array);
  let len = 0;
  for (const value of v) len += value * value;
  len = Math.sqrt(len) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= len;
  return v;
}

async function masksFor(f: ReturnType<typeof prepare>) {
  const s = await session(`seg-${size}`);
  const out = await s.run({ images: f.tensor });
  const det = out[s.outputNames[0]], proto = out[s.outputNames[1]];
  const anchors = det.dims[2] as number;
  const data = det.data as Float32Array, p = proto.data as Float32Array;
  const ph = proto.dims[2] as number, pw = proto.dims[3] as number;
  const masks: Mask[] = [];
  for (const d of select(data, anchors, 0.35, f)) {
    const coef = Array.from({ length: 32 }, (_, k) => data[(84 + k) * anchors + d.i]);
    const cx = data[d.i] / 4, cy = data[anchors + d.i] / 4, bw = data[2 * anchors + d.i] / 8, bh = data[3 * anchors + d.i] / 8;
    const x0 = Math.max(0, Math.floor(cx - bw)), y0 = Math.max(0, Math.floor(cy - bh));
    const x1 = Math.min(pw, Math.ceil(cx + bw)), y1 = Math.min(ph, Math.ceil(cy + bh));
    const w = x1 - x0, h = y1 - y0;
    if (w < 3 || h < 6) continue;
    const grid = new Float32Array(w * h);
    for (let k = 0; k < 32; k++) {
      const c = coef[k], offset = k * ph * pw;
      for (let y = 0; y < h; y++) {
        const row = offset + (y0 + y) * pw + x0;
        for (let x = 0; x < w; x++) grid[y * w + x] += c * p[row + x];
      }
    }
    const contour = traceContour(grid, w, h);
    if (!contour) continue;
    for (let i = 0; i < contour.length; i += 2) {
      contour[i] = f.fx((x0 + contour[i]) * 4);
      contour[i + 1] = f.fy((y0 + contour[i + 1]) * 4);
    }
    masks.push({ box: d.box, contour });
  }
  return masks;
}

async function process(msg: Extract<ToWorker, { type: "frame" }>) {
  const { bitmap, id } = msg;
  const k = Math.min(1, 1280 / Math.max(bitmap.width, bitmap.height));
  source.c.width = Math.round(bitmap.width * k);
  source.c.height = Math.round(bitmap.height * k);
  source.g.drawImage(bitmap, 0, 0, source.c.width, source.c.height);
  bitmap.close();
  frames++;

  const started = performance.now();
  const f = prepare(source.c.width, source.c.height);
  const s = await session(`pose-${size}`);
  const out = (await s.run({ images: f.tensor }))[s.outputNames[0]];
  const data = out.data as Float32Array, anchors = out.dims[2] as number;
  const gains = whiteBalance(f.rgba);
  const x0 = f.fx(0), y0 = f.fy(0), sx = f.fx(f.w) - x0, sy = f.fy(f.h) - y0;
  const toInput = (x: number, y: number): [number, number] => [Math.floor(((x - x0) / sx) * f.w), Math.floor(((y - y0) / sy) * f.h)];
  const dets: Detection[] = select(data, anchors, 0.25, f).map(({ i, score, box }) => {
    const kpts = new Float32Array(51);
    for (let j = 0; j < 17; j++) {
      kpts[j * 3] = f.fx(data[(5 + j * 3) * anchors + i]);
      kpts[j * 3 + 1] = f.fy(data[(6 + j * 3) * anchors + i]);
      kpts[j * 3 + 2] = data[(7 + j * 3) * anchors + i];
    }
    return { box, score, kpts, color: colors(kpts, f.rgba, f.w, f.h, gains, toInput), emb: null };
  });
  const ms = performance.now() - started;
  average = average * 0.85 + ms * 0.15;

  // Appearance vectors: newcomers first, then whoever the game is most unsure about.
  const rank = (d: Detection) => {
    const i = msg.priority.findIndex((box) => iou(box, d.box) > 0.4);
    return i < 0 ? -1 : i;
  };
  const budget = backend === "webgpu" || average < 70 ? 3 : 1;
  const queue = dets.filter((d) => d.score > 0.45).sort((a, b) => rank(a) - rank(b)).slice(0, budget);
  // Identification failing must never stop tracking.
  for (const d of queue) d.emb = await embed(d.box).catch((e) => (console.warn(e), null));
  scope.postMessage({ type: "result", id, dets, ms }, dets.map((d) => d.kpts.buffer));

  // Silhouettes cost a second network pass, so they alternate with tracking-only frames. Optical flow
  // bends the last outline along with the body in between. The first one is fetched straight away.
  const every = average < 45 ? 2 : 3;
  if (msg.wantMasks && dets.length && (frames % every === 0 || frames === 1)) {
    const masks = await masksFor(f);
    scope.postMessage({ type: "masks", id, masks }, masks.map((m) => m.contour.buffer));
  }

  // Adapt the input size to the phone, with a long cool-down so it cannot flap.
  if (frames - switchedAt > 90 && ((size === "hi" && average > 130) || (size === "lo" && average < 30))) {
    size = size === "hi" ? "lo" : "hi";
    switchedAt = frames;
  }
}

let ready: Promise<void> | null = null;
let queue = Promise.resolve();
let failures = 0;

/** One frame at a time: a session cannot run twice at once. */
async function handle(msg: Extract<ToWorker, { type: "frame" }>) {
  try {
    await ready;
    await process(msg);
    failures = 0;
  } catch (err) {
    console.error(err);
    // A single bad frame is harmless; a run of them means this engine does not work on this device.
    if (++failures === 3) scope.postMessage({ type: "error", message: `Body tracking stopped: ${String((err as Error)?.message ?? err)}` });
  }
  scope.postMessage({ type: "idle", id: msg.id });
}

scope.onmessage = (e) => {
  const msg = e.data;
  if (msg.type === "init") {
    ready = init(msg.base, msg.threads, msg.safe);
    ready.catch((err) => scope.postMessage({ type: "error", message: String(err?.message ?? err) }));
    return;
  }
  queue = queue.then(() => handle(msg));
};
