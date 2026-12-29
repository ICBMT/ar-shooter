// Restores every binary asset the game needs. Safe to run repeatedly: existing files are skipped.
// Weapon scans: polyhaven.com (CC0).
// Person detection + silhouettes: Ultralytics YOLO11n (AGPL-3.0). Re-identification: OSNet x0.25 (MIT).
// Runtime: ONNX Runtime Web (MIT). All free, all run on the phone itself.
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resizeYolo, singleBatch } from "./reshape-onnx.mjs";

process.chdir(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));

const MODELS = ["bolt_action_rifle_7_62", "service_pistol", "antique_katana_01", "machete", "hatchet", "baseball_bat", "stick_grenade", "medical_tape"];
const ULTRALYTICS = "https://github.com/ultralytics/assets/releases/download/v8.3.0";
const SOURCES = {
  pose: { url: `${ULTRALYTICS}/yolo11n-pose.onnx`, sha256: "93e2866b0ce678f99b4dd88af0c12e9ea2edf079a361dc2ecbc6226b77ff6408" },
  seg: { url: `${ULTRALYTICS}/yolo11n-seg.onnx`, sha256: "0bc32bc92e985b881141ef9bd2216e2a746f70519d0d24da9fc85decc4428cf4" },
  reid: {
    url: "https://huggingface.co/anriha/osnet_x0_25_msmt17/resolve/main/osnet_x0_25_msmt17.onnx",
    sha256: "e78604f4ccda49b8f41cd0f8f7303800ce75d2361895ebb0729513c1bf53d277",
  },
};
// Keep in step with SIZES in src/lib/client/vision/worker.ts
const SIZES = { hi: [384, 640], lo: [256, 448] };
const RUNTIME = ["ort.wasm.min.js", "ort.webgpu.min.js", "ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm", "ort-wasm-simd-threaded.asyncify.mjs", "ort-wasm-simd-threaded.asyncify.wasm"];
const headers = { "User-Agent": "ar-strike-asset-fetch" };

const exists = async (file) => ((await stat(file).catch(() => null))?.size ?? 0) > 0;

async function get(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(180_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      if (attempt >= 3) throw new Error(`Could not download ${url}: ${e.message}`);
    }
  }
}

async function put(file, data) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(`${file}.part`, data); // never leave a half-written asset behind
  await rename(`${file}.part`, file);
}

async function save(url, file) {
  if (await exists(file)) return;
  await put(file, await get(url));
  console.log("  downloaded", file);
}

/** A model is complete when its .gltf and every file it references are present. */
async function modelComplete(dir) {
  try {
    const gltf = JSON.parse(await readFile(`${dir}/model.gltf`, "utf8"));
    const refs = [...(gltf.buffers ?? []), ...(gltf.images ?? [])].map((r) => r.uri).filter(Boolean);
    return (await Promise.all(refs.map((r) => exists(path.join(dir, decodeURIComponent(r)))))).every(Boolean);
  } catch {
    return false;
  }
}

/** Downloads an original model into ./.cache and checks it is exactly the file we know how to adapt. */
async function source(name) {
  const { url, sha256 } = SOURCES[name];
  const file = `.cache/${name}.onnx`;
  const hash = (data) => createHash("sha256").update(data).digest("hex");
  if (await exists(file)) {
    const data = await readFile(file);
    if (hash(data) === sha256) return data;
  }
  console.log(`  downloading ${url}`);
  const data = await get(url);
  if (hash(data) !== sha256) throw new Error(`${url} did not match its expected checksum`);
  await put(file, data);
  return data;
}

try {
  for (const id of MODELS) {
    const dir = `public/models/${id}`;
    if (await modelComplete(dir)) continue;
    const info = JSON.parse(await get(`https://api.polyhaven.com/files/${id}`));
    const gltf = info.gltf["1k"].gltf;
    await save(gltf.url, `${dir}/model.gltf`);
    for (const [rel, f] of Object.entries(gltf.include)) await save(f.url, `${dir}/${rel}`);
  }

  for (const name of ["pose", "seg"]) {
    for (const [size, [h, w]] of Object.entries(SIZES)) {
      const file = `public/ai/${name}-${size}.onnx`;
      if (!(await exists(file))) await put(file, resizeYolo(await source(name), h, w));
    }
  }
  if (!(await exists("public/ai/reid.onnx"))) await put("public/ai/reid.onnx", singleBatch(await source("reid")));

  // Always copy, so the runtime matches the installed library version.
  await mkdir("public/ort", { recursive: true });
  for (const f of RUNTIME) {
    const from = path.join("node_modules/onnxruntime-web/dist", f), to = path.join("public/ort", f);
    // Only touch files that changed, so ./start.sh does not rebuild the game on every launch.
    if (!(await exists(to)) || !(await readFile(from)).equals(await readFile(to))) await copyFile(from, to);
  }
  console.log("Assets ready.");
} catch (e) {
  console.error(`\n${e.message}\nCheck your internet connection and run ./start.sh again.`);
  process.exit(1);
}
