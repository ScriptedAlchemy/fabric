export const ownershipParameterCount = 1307;
const count = ownershipParameterCount;
const rate = Math.fround(0.03);
const f = Math.fround;

function pack(examples, train) {
  if (!Array.isArray(examples)) throw new TypeError("Expected an array of page observations");
  const packed = new Uint32Array(examples.length * 4);
  for (let i = 0; i < examples.length; i++) {
    const { page, score, wrote, context = 0, grantUs, upgrade } = examples[i];
    if (!Number.isInteger(context) || context < 0 || context >= 64) throw new RangeError("Expected a six-bit resource context");
    if (grantUs !== undefined && (!Number.isInteger(grantUs) || grantUs < 1 || grantUs > 1_000_000 || typeof upgrade !== "boolean")) throw new RangeError("Expected a grant duration of 1..1000000 microseconds and its upgrade flag");
    if (!Number.isInteger(page) || page < 0 || page > 0xffffffff) throw new RangeError("Expected a uint32 page index");
    if (!Number.isInteger(score) || score < -3 || score > 5) throw new RangeError("Expected an integer score from -3 through 5");
    if (train && wrote !== false && wrote !== true && wrote !== 0 && wrote !== 1) throw new TypeError("Expected a boolean write outcome");
    packed[4 * i] = page;
    packed[4 * i + 1] = score;
    packed[4 * i + 2] = train ? ((grantUs ?? 0) << 2) | (upgrade ? 2 : 0) | Number(wrote) : 0;
    packed[4 * i + 3] = context;
  }
  return packed;
}

function cpu(weights) {
  let closed = false;
  function ready() { if (closed) throw new Error("Ownership model is disposed"); }
  function run(examples, train) {
    ready();
    const rows = pack(examples, train);
    const probabilities = new Float32Array(examples.length);
    for (let i = 0; i < examples.length; i++) {
      const page = rows[i * 4], score = rows[i * 4 + 1] | 0;
      const norm = f(score / 5), hash = 2 + (Math.imul(page, 2654435761) >>> 26);
      const mod = 66 + (page % 16), bucket = 82 + score + 3;
      const context = rows[i * 4 + 3];
      const joint = 155 + ((Math.imul(page >>> 2, 2654435761) ^ Math.imul(context, 2246822519)) >>> 22);
      let sum = f(weights[0] + f(weights[1] * norm));
      sum = f(f(f(sum + weights[hash]) + weights[mod]) + weights[bucket]);
      sum = f(f(sum + weights[91 + context]) + weights[joint]);
      const p = f(1 / f(1 + f(Math.exp(-Math.max(-16, Math.min(16, sum))))));
      probabilities[i] = p;
      if (train) {
        const outcome = rows[i * 4 + 2];
        const change = f(rate * f((outcome & 1) - p));
        weights[0] += change; weights[1] += f(change * norm);
        weights[hash] += change; weights[mod] += change; weights[bucket] += change;
        weights[91 + context] += change; weights[joint] += change;
        const us = outcome >>> 2;
        if (us) {
          const slot = 1179 + 2 * context + ((outcome >>> 1) & 1);
          weights[slot] = weights[slot] > 0 ? weights[slot] + f((us - weights[slot]) / 16) : us;
        }
      }
    }
    return probabilities;
  }
  return {
    backend: "cpu",
    async predict(examples) { return run(examples, false); },
    async train(examples) { return run(examples, true); },
    async exportWeights() { ready(); return weights.slice(); },
    async dispose() { closed = true; },
  };
}

const shader = `
struct Example { page: u32, score: i32, outcome: u32, context: u32 }
@group(0) @binding(0) var<storage, read_write> weights: array<f32, ${count}>;
@group(0) @binding(1) var<storage, read> examples: array<Example>;
@group(0) @binding(2) var<storage, read_write> probabilities: array<f32>;

fn indices(x: Example) -> vec3u {
  return vec3u(2u + ((x.page * 2654435761u) >> 26u), 66u + x.page % 16u, u32(85 + x.score));
}
fn joint(x: Example) -> u32 {
  return 155u + ((((x.page >> 2u) * 2654435761u) ^ (x.context * 2246822519u)) >> 22u);
}
fn probability(idx: vec3u, norm: f32, x: Example) -> f32 {
  let sum = weights[0] + weights[1] * norm + weights[idx.x] + weights[idx.y] + weights[idx.z] + weights[91u+x.context] + weights[joint(x)];
  return 1.0 / (1.0 + exp(-clamp(sum, -16.0, 16.0)));
}
@compute @workgroup_size(64)
fn predict(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= arrayLength(&examples)) { return; }
  let x = examples[id.x];
  probabilities[id.x] = probability(indices(x), f32(x.score) / 5.0, x);
}
@compute @workgroup_size(1)
fn train() {
  // Later labels in this batch must see every earlier update.
  for (var i = 0u; i < arrayLength(&examples); i++) {
    let x = examples[i];
    let idx = indices(x);
    let norm = f32(x.score) / 5.0;
    let p = probability(idx, norm, x);
    probabilities[i] = p;
    let change = 0.03 * (f32(x.outcome & 1u) - p);
    weights[0] += change;
    weights[1] += change * norm;
    weights[idx.x] += change;
    weights[idx.y] += change;
    weights[idx.z] += change;
    weights[91u + x.context] += change;
    weights[joint(x)] += change;
    let us = f32(x.outcome >> 2u);
    if (us > 0.0) {
      let slot = 1179u + 2u * x.context + ((x.outcome >> 1u) & 1u);
      let previous = weights[slot];
      weights[slot] = select(us, previous + (us - previous) / 16.0, previous > 0.0);
    }
  }
}`;

async function gpu(device, weights, ownsDevice) {
  const module = device.createShaderModule({ code: shader });
  const [predict, train] = await Promise.all(["predict", "train"].map(entryPoint =>
    device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint } })));
  const { STORAGE, COPY_SRC, COPY_DST, MAP_READ } = globalThis.GPUBufferUsage;
  const buffer = (size, usage) => device.createBuffer({ size, usage });
  const model = buffer(weights.byteLength, STORAGE | COPY_SRC | COPY_DST);
  device.queue.writeBuffer(model, 0, weights);
  let closed = false;
  function ready() { if (closed) throw new Error("Ownership model is disposed"); }

  async function readBack(encoder, source, size) {
    const copy = buffer(size, MAP_READ | COPY_DST);
    try {
      encoder.copyBufferToBuffer(source, 0, copy, 0, size);
      device.queue.submit([encoder.finish()]);
      await copy.mapAsync(globalThis.GPUMapMode.READ);
      return new Float32Array(copy.getMappedRange().slice(0));
    } finally { copy.destroy(); }
  }

  async function run(examples, training) {
    ready();
    const rows = pack(examples, training);
    if (!rows.length) return new Float32Array();
    if (rows.byteLength > device.limits.maxBufferSize) throw new RangeError("Batch exceeds GPU buffer limit");
    const pipeline = training ? train : predict;
    const bytes = examples.length * 4;
    const input = buffer(rows.byteLength, STORAGE | COPY_DST);
    const output = buffer(bytes, STORAGE | COPY_SRC);
    try {
      device.queue.writeBuffer(input, 0, rows);
      const encoder = device.createCommandEncoder();
      // One submission per batch. Separate dispatches order the updates and bound GPU loop length.
      const chunk = 1024;
      for (let start = 0; start < examples.length; start += chunk) {
        const n = Math.min(chunk, examples.length - start);
        const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
          { binding: 0, resource: { buffer: model } },
          { binding: 1, resource: { buffer: input, offset: start * 16, size: n * 16 } },
          { binding: 2, resource: { buffer: output, offset: start * 4, size: n * 4 } },
        ] });
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bind);
        pass.dispatchWorkgroups(training ? 1 : Math.ceil(n / 64));
        pass.end();
      }
      return await readBack(encoder, output, bytes);
    } finally { input.destroy(); output.destroy(); }
  }
  return {
    backend: "webgpu",
    predict(examples) { return run(examples, false); },
    train(examples) { return run(examples, true); },
    async exportWeights() { ready(); return readBack(device.createCommandEncoder(), model, weights.byteLength); },
    async dispose() {
      if (closed) return;
      closed = true;
      try { await device.queue.onSubmittedWorkDone(); }
      finally { model.destroy(); if (ownsDevice) device.destroy(); }
    },
  };
}

export async function createOwnershipModel({ device, weights } = {}) {
  if (weights !== undefined && weights?.length !== count && weights?.length !== 91) throw new RangeError(`Expected ${count} ownership weights or a 91-weight checkpoint`);
  const initial = new Float32Array(count);
  if (weights) initial.set(weights);
  if (!initial.every(Number.isFinite)) throw new RangeError("Weights must be finite float32 values");
  if (initial.subarray(1179).some(v => v < 0 || v > 1_000_000)) throw new RangeError("Invalid learned grant latency");
  const ownsDevice = device === undefined;
  if (ownsDevice) {
    try {
      const adapter = await globalThis.navigator?.gpu?.requestAdapter();
      device = await adapter?.requestDevice();
    } catch { device = null; }
  }
  if (!device) return cpu(initial);
  try { return await gpu(device, initial, ownsDevice); }
  catch (error) { if (ownsDevice) device.destroy(); throw error; }
}
