export interface PageObservation {
  page: number;
  score: number;
  context?: number;
}

export type TrainingObservation = PageObservation & { wrote: boolean | 0 | 1 } & (
  | { grantUs?: never; upgrade?: boolean }
  | { grantUs: number; upgrade: boolean }
);

export interface OwnershipModel {
  readonly backend: "cpu";
  predict(examples: readonly PageObservation[]): Promise<Float32Array<ArrayBuffer>>;
  train(examples: readonly TrainingObservation[]): Promise<Float32Array<ArrayBuffer>>;
  exportWeights(): Promise<Float32Array<ArrayBuffer>>;
  dispose(): Promise<void>;
}

export const ownershipParameterCount = 1307;
const count = ownershipParameterCount;
const rate = Math.fround(0.03);
const f = Math.fround;

function pack(examples: readonly (PageObservation & Partial<TrainingObservation>)[], train: boolean) {
  if (!Array.isArray(examples)) throw new TypeError("Expected an array of page observations");
  const packed = new Uint32Array(examples.length * 4);
  for (const [i, { page, score, wrote, context = 0, grantUs, upgrade }] of examples.entries()) {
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

function cpu(weights: Float32Array<ArrayBuffer>): OwnershipModel {
  // All coefficient slots are in the validated, fixed-size model. Row indexes are bounded by pack().
  const coefficient = (slot: number) => weights[slot]!;
  let closed = false;
  function ready() { if (closed) throw new Error("Ownership model is disposed"); }
  function run(examples: readonly (PageObservation & Partial<TrainingObservation>)[], train: boolean) {
    ready();
    const rows = pack(examples, train);
    const probabilities = new Float32Array(examples.length);
    for (let i = 0; i < examples.length; i++) {
      const page = rows[i * 4]!, score = rows[i * 4 + 1]! | 0;
      const norm = f(score / 5), hash = 2 + (Math.imul(page, 2654435761) >>> 26);
      const mod = 66 + (page % 16), bucket = 82 + score + 3;
      const context = rows[i * 4 + 3]!;
      const joint = 155 + ((Math.imul(page >>> 2, 2654435761) ^ Math.imul(context, 2246822519)) >>> 22);
      let sum = f(coefficient(0) + f(coefficient(1) * norm));
      sum = f(f(f(sum + coefficient(hash)) + coefficient(mod)) + coefficient(bucket));
      sum = f(f(sum + coefficient(91 + context)) + coefficient(joint));
      const p = f(1 / f(1 + f(Math.exp(-Math.max(-16, Math.min(16, sum))))));
      probabilities[i] = p;
      if (train) {
        const outcome = rows[i * 4 + 2]!;
        const change = f(rate * f((outcome & 1) - p));
        weights[0] = coefficient(0) + change; weights[1] = coefficient(1) + f(change * norm);
        weights[hash] = coefficient(hash) + change; weights[mod] = coefficient(mod) + change; weights[bucket] = coefficient(bucket) + change;
        weights[91 + context] = coefficient(91 + context) + change; weights[joint] = coefficient(joint) + change;
        const us = outcome >>> 2;
        if (us) {
          const slot = 1179 + 2 * context + ((outcome >>> 1) & 1);
          const previous = coefficient(slot);
          weights[slot] = previous > 0 ? previous + f((us - previous) / 16) : us;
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

export async function createOwnershipModel({ weights }: { weights?: ArrayLike<number> | undefined } = {}): Promise<OwnershipModel> {
  if (weights !== undefined && weights?.length !== count && weights?.length !== 91) throw new RangeError(`Expected ${count} ownership weights or a 91-weight checkpoint`);
  const initial = new Float32Array(count);
  if (weights) initial.set(weights);
  if (!initial.every(Number.isFinite)) throw new RangeError("Weights must be finite float32 values");
  if (initial.subarray(1179).some(v => v < 0 || v > 1_000_000)) throw new RangeError("Invalid learned grant latency");
  return cpu(initial);
}
