// Adapts the official ONNX exports to the shapes a phone actually needs, with no Python or extra packages.
//  - YOLO11 ships fixed at 640x640. A 16:9 camera frame wastes ~40% of that on padding, so the few
//    size-dependent constants (attention reshapes, anchors, strides) are rewritten for other sizes.
//  - The re-identification network ships with a fixed batch of 16; it is rewritten to a batch of 1.

// ---- a minimal protobuf reader / writer (ONNX is plain protobuf) ----
function read(buf) {
  const out = [];
  let p = 0;
  const varint = () => {
    let r = 0n;
    for (let s = 0n; ; s += 7n) {
      const b = buf[p++];
      r |= BigInt(b & 127) << s;
      if (b < 128) return r;
    }
  };
  while (p < buf.length) {
    const key = Number(varint());
    const f = key >> 3, w = key & 7;
    let d;
    if (w === 0) d = varint();
    else if (w === 2) {
      const n = Number(varint());
      d = buf.subarray(p, (p += n));
    } else if (w === 5) d = buf.subarray(p, (p += 4));
    else if (w === 1) d = buf.subarray(p, (p += 8));
    else throw new Error("Unsupported ONNX encoding");
    out.push({ f, w, d });
  }
  return out;
}

function encodeVarint(v) {
  let n = BigInt.asUintN(64, BigInt(v));
  const bytes = [];
  do {
    let b = Number(n & 127n);
    n >>= 7n;
    if (n) b |= 128;
    bytes.push(b);
  } while (n);
  return Buffer.from(bytes);
}

function write(fields) {
  const parts = [];
  for (const { f, w, d } of fields) {
    parts.push(encodeVarint((f << 3) | w));
    if (w === 0) parts.push(encodeVarint(d));
    else if (w === 2) parts.push(encodeVarint(d.length), d);
    else parts.push(d);
  }
  return Buffer.concat(parts);
}

const sub = (fields, f, fn) => fields.map((x) => (x.f === f ? { ...x, d: fn(x.d) } : x));

/** TensorProto dims, packed or not. */
function dimsOf(tensor) {
  const out = [];
  for (const x of tensor.filter((t) => t.f === 1)) {
    if (x.w === 0) out.push(Number(x.d));
    else {
      let v = 0, s = 1;
      for (const b of x.d) {
        v += (b & 127) * s;
        if (b < 128) out.push(v), (v = 0), (s = 1);
        else s *= 128;
      }
    }
  }
  return out;
}

const INT64 = 7, FLOAT = 1;

/** Applies `edit(dims, type, raw)` to every constant tensor in the graph. */
function mapTensors(graph, edit) {
  const tensor = (buf) => {
    const t = read(buf);
    const raw = t.find((x) => x.f === 9)?.d;
    if (!raw) return buf;
    const dims = dimsOf(t);
    const type = Number(t.find((x) => x.f === 2)?.d ?? 0n);
    const next = edit(dims, type, raw);
    if (!next) return buf;
    const rest = t.filter((x) => x.f !== 1 && x.f !== 9);
    return write([...next.dims.map((d) => ({ f: 1, w: 0, d: BigInt(d) })), ...rest, { f: 9, w: 2, d: next.raw }]);
  };
  return graph.map((entry) => {
    if (entry.f === 5) return { ...entry, d: tensor(entry.d) };
    if (entry.f !== 1) return entry;
    const node = read(entry.d);
    if (node.find((x) => x.f === 4)?.d.toString() !== "Constant") return entry;
    return { ...entry, d: write(sub(node, 5, (attr) => write(sub(read(attr), 5, tensor)))) };
  });
}

/** Rewrites the declared shape of a graph input/output. */
function setShape(valueInfo, shape) {
  const dims = shape.map((d) => ({ f: 1, w: 2, d: write([{ f: 1, w: 0, d: BigInt(d) }]) }));
  return write(sub(read(valueInfo), 2, (type) => write(sub(read(type), 1, (tt) => write(sub(read(tt), 2, () => write(dims)))))));
}

function shapeOf(valueInfo) {
  const type = read(read(valueInfo).find((x) => x.f === 2).d);
  const shape = read(read(type.find((x) => x.f === 1).d).find((x) => x.f === 2).d);
  return shape.map((dim) => Number(read(dim.d).find((x) => x.f === 1)?.d ?? 0n));
}

/** int64 shape constants: replace values according to `swap`. */
function swapInts(raw, swap) {
  const out = Buffer.from(raw);
  const values = Array.from({ length: raw.length / 8 }, (_, i) => Number(raw.readBigInt64LE(i * 8)));
  const next = swap(values);
  if (!next) return null;
  next.forEach((v, i) => out.writeBigInt64LE(BigInt(v), i * 8));
  return out;
}

const transform = (buf, fn) => write(sub(read(buf), 7, (g) => write(fn(read(g)))));

/** YOLO11 (pose or seg) exported at 640x640 → the same network at height x width. */
export function resizeYolo(buf, height, width) {
  const grids = [8, 16, 32].map((s) => ({ s, w: width / s, h: height / s }));
  const total = grids.reduce((n, g) => n + g.w * g.h, 0);
  const cells = (height / 32) * (width / 32);
  const anchors = grids.flatMap((g) => Array.from({ length: g.w * g.h }, (_, i) => ({ x: (i % g.w) + 0.5, y: Math.floor(i / g.w) + 0.5, s: g.s })));

  return transform(buf, (graph) => {
    const patched = mapTensors(graph, (dims, type, raw) => {
      if (type === INT64 && dims.length === 1) {
        const next = swapInts(raw, (v) => {
          if (!v.some((n) => n === 400 || n === 8400 || n === 20)) return null;
          if (v.length === 4 && v[2] === 20 && v[3] === 20) return [v[0], v[1], height / 32, width / 32];
          return v.map((n) => (n === 8400 ? total : n === 400 ? cells : n));
        });
        return next && { dims, raw: next };
      }
      if (type !== FLOAT || dims.at(-1) !== 8400) return null;
      const out = Buffer.alloc((raw.length / 8400) * total);
      if (dims.at(-2) === 2) {
        // Anchor centres (x row, then y row), possibly shifted by a constant.
        const shift = raw.readFloatLE(0) - 0.5;
        anchors.forEach((a, i) => {
          out.writeFloatLE(a.x + shift, i * 4);
          out.writeFloatLE(a.y + shift, (total + i) * 4);
        });
      } else {
        const scale = raw.readFloatLE(0) / 8;
        anchors.forEach((a, i) => out.writeFloatLE(a.s * scale, i * 4));
      }
      return { dims: [...dims.slice(0, -1), total], raw: out };
    });
    return patched
      .filter((x) => x.f !== 13) // cached intermediate shapes are recomputed by the runtime
      .map((x) => {
        if (x.f === 11) {
          const shape = shapeOf(x.d);
          return shape[2] === 640 ? { ...x, d: setShape(x.d, [1, 3, height, width]) } : x;
        }
        if (x.f === 12) {
          const shape = shapeOf(x.d);
          if (shape.length === 3) return { ...x, d: setShape(x.d, [shape[0], shape[1], total]) };
          return { ...x, d: setShape(x.d, [shape[0], shape[1], height / 4, width / 4]) };
        }
        return x;
      });
  });
}

/** OSNet exported with batch 16 → batch 1. */
export function singleBatch(buf) {
  return transform(buf, (graph) =>
    mapTensors(graph, (dims, type, raw) => {
      if (type !== INT64 || dims.length !== 1) return null;
      const next = swapInts(raw, (v) => (v[0] === 16 && v.length > 1 ? [1, ...v.slice(1)] : null));
      return next && { dims, raw: next };
    })
      .filter((x) => x.f !== 13)
      .map((x) => (x.f === 11 || x.f === 12 ? (shapeOf(x.d)[0] === 16 ? { ...x, d: setShape(x.d, [1, ...shapeOf(x.d).slice(1)]) } : x) : x)),
  );
}
