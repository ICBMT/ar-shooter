// Messages between the game and the inference worker. All coordinates are 0..1 of the camera frame.
export type Box = [number, number, number, number]; // x0, y0, x1, y1

export type Detection = {
  box: Box;
  score: number;
  kpts: Float32Array; // 17 COCO keypoints × (x, y, confidence)
  color: number[] | null; // outfit histogram: 16 bins torso + 16 bins legs
  emb: Float32Array | null; // unit-length appearance vector from the re-identification network
};

export type Mask = { box: Box; contour: Float32Array };

export type ToWorker =
  | { type: "init"; base: string; threads: number; safe: boolean }
  | { type: "frame"; id: number; bitmap: ImageBitmap; wantMasks: boolean; priority: Box[] };

export type FromWorker =
  | { type: "status"; message: string }
  | { type: "ready"; backend: "webgpu" | "wasm"; threads: number }
  | { type: "error"; message: string }
  | { type: "result"; id: number; dets: Detection[]; ms: number }
  | { type: "masks"; id: number; masks: Mask[] }
  | { type: "idle"; id: number };
