import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createOwnershipModel } from "../federation/ownership-model.mjs";

const moduleUrl = new URL("../federation/ownership-model.mjs", import.meta.url);
function samples(seed, n, drift) {
  const next = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed >>> 0; };
  return Array.from({ length: n }, () => {
    const page = next(), score = next() % 9 - 3;
    return { page, score, context: page % 64, grantUs: 20 + page % 3000, upgrade: score > 0, wrote: drift ? score < 1 : score >= 1 };
  });
}
const corpus = {
  first: samples(87213, 2049, false), second: samples(9094, 3075, true),
  stable: samples(80131, 513, false), drift: samples(2301, 513, true),
};

async function exercise({ url, hardware, corpus }) {
  const { createOwnershipModel } = await import(url);
  const adapter = hardware && await navigator.gpu?.requestAdapter();
  if (hardware && (!adapter || adapter.info.isFallbackAdapter !== false))
    throw new Error("No confirmed non-fallback WebGPU adapter");
  const device = adapter ? await adapter.requestDevice() : null;
  const gpuErrors = [];
  device?.addEventListener("uncapturederror", event => gpuErrors.push(event.error.message));
  const model = await createOwnershipModel({ device });
  let restored;
  try {
    const pending = [
      model.train(corpus.first), model.predict(corpus.stable), model.predict(corpus.drift),
      model.train(corpus.second), model.predict(corpus.drift), model.exportWeights(),
    ];
    const [a, stable, beforeDrift, b, afterDrift, weights] = await Promise.all(pending);
    restored = await createOwnershipModel({ device, weights });
    const again = await restored.predict(corpus.drift);
    const stored = await restored.exportWeights();
    weights[0] += 10;
    const independent = (await model.exportWeights())[0] === stored[0] && (await restored.exportWeights())[0] === stored[0];
    return {
      backend: model.backend, adapter: adapter ? { vendor: adapter.info.vendor, architecture: adapter.info.architecture } : null,
      training: [...a, ...b], stable: [...stable], beforeDrift: [...beforeDrift], afterDrift: [...afterDrift],
      again: [...again], weights: [...stored], independent, gpuErrors,
    };
  } finally { await restored?.dispose(); await model.dispose(); device?.destroy(); }
}

async function nativeReference(t) {
  const dir = await mkdtemp(join(tmpdir(), "ownership-native-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binary = join(dir, "reference");
  const header = fileURLToPath(new URL("../native/", import.meta.url));
  execFileSync(process.env.CXX || "c++", ["-O2", "-std=c++17", "-I", header, "-x", "c++", "-", "-o", binary], {
    input: `#include "ownership-model.h"
#include <cstdio>
int main() {
  OwnershipLogistic model;
  unsigned page, context, us, upgrade; int score, wrote;
  while (std::scanf("%u %d %d %u %u %u", &page, &score, &wrote, &context, &us, &upgrade) == 6) {
    float p = model.predict(page, score, context);
    std::fwrite(&p, sizeof(p), 1, stdout);
    model.train(page, score, wrote != 0, context);
    model.trainGrant(context, upgrade != 0, us);
  }
  std::fwrite(model.weights.data(), sizeof(float), model.weights.size(), stdout);
}`,
  });
  const input = [...corpus.first, ...corpus.second].map(x => [x.page, x.score, +x.wrote, x.context, x.grantUs, +x.upgrade].join(" ")).join("\n");
  const bytes = execFileSync(binary, [], { input });
  const values = Array.from({ length: bytes.length / 4 }, (_, i) => bytes.readFloatLE(i * 4));
  return { predictions: values.slice(0, -1307), weights: values.slice(-1307) };
}

function maximumError(actual, expected) {
  assert.equal(actual.length, expected.length);
  return actual.reduce((max, v, i) => Math.max(max, Math.abs(v - expected[i])), 0);
}

function verify(result, reference, backend) {
  const brier = (prediction, set) => prediction.reduce((sum, value, i) => sum + (value - Number(set[i].wrote)) ** 2, 0) / set.length;
  const stable = brier(result.stable, corpus.stable), driftBefore = brier(result.beforeDrift, corpus.drift);
  const driftAfter = brier(result.afterDrift, corpus.drift);
  assert.equal(result.backend, backend);
  assert.equal(result.training[0], 0.5);
  assert.ok(stable < 0.025 && driftBefore > 0.75 && driftAfter < 0.025);
  assert.deepEqual(result.again, result.afterDrift);
  assert.equal(result.independent, true);
  assert.deepEqual(result.gpuErrors, []);
  const predictionError = maximumError(result.training, reference.predictions);
  const weightError = maximumError(result.weights, reference.weights);
  assert.ok(predictionError < 2e-5 && weightError < 2e-5, JSON.stringify({ predictionError, weightError }));
  return { ...result.adapter, labels: result.training.length, predictionError, weightError, stable, driftBefore, driftAfter };
}

test("chronological CPU updates match native weights and adapt to held-out drift", async t => {
  const native = await nativeReference(t);
  const result = await exercise({ url: moduleUrl.href, hardware: false, corpus });
  t.diagnostic(JSON.stringify(verify(result, native, "cpu")));
});

test("ownership model validates the whole batch before updating", async () => {
  const model = await createOwnershipModel({ device: null });
  await assert.rejects(model.train([corpus.first[0], { page: 0x100000000, score: 0, wrote: false }]), /uint32/);
  await assert.rejects(model.train([{ page: 0, score: 3 }]), /outcome/);
  await assert.rejects(model.predict([{ page: 0, score: -4 }]), /score/);
  assert.deepEqual(await model.exportWeights(), new Float32Array(1307));
  assert.deepEqual(await model.predict([]), new Float32Array());
  await model.dispose();
  await assert.rejects(model.exportWeights(), /disposed/);
  await assert.rejects(createOwnershipModel({ weights: new Float32Array(3) }), /91/);
  await assert.rejects(createOwnershipModel({ weights: new Float32Array(91).fill(NaN) }), /finite/);
});

test("a migrated learner separates opposite write outcomes for the same page by context", async () => {
  const legacy = new Float32Array(91);
  legacy[0] = 0.125;
  const model = await createOwnershipModel({ device: null, weights: legacy });
  try {
    const initial = await model.exportWeights();
    assert.deepEqual(initial.slice(0, 91), legacy);
    assert.ok(initial.slice(91).every(weight => weight === 0));
    const observations = [0, 1].map(context => ({ page: 42, score: 0, context, wrote: Boolean(context) }));
    await model.train(Array.from({ length: 1000 }, (_, i) => observations[i % 2]));
    const [cold, hot] = await model.predict(observations);
    assert.ok(cold < 0.05 && hot > 0.95);
  } finally { await model.dispose(); }
});

test("hardware WebGPU batches match native ownership SGD", { skip: process.env.OWNERSHIP_WEBGPU !== "1" }, async t => {
  const { chromium } = await import("playwright");
  const source = await readFile(moduleUrl);
  const server = createServer((req, res) => {
    if (req.url === "/ownership-model.mjs") { res.writeHead(200, { "content-type": "text/javascript" }); res.end(source); }
    else res.end("<!doctype html><title>Ownership model test</title>");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || "chrome",
    args: ["--enable-unsafe-webgpu", ...(process.platform === "darwin" ? ["--use-angle=metal"] : [])] });
  try {
    const page = await browser.newPage();
    await page.goto("http://127.0.0.1:" + server.address().port);
    const result = await page.evaluate(exercise, { url: "/ownership-model.mjs", hardware: true, corpus });
    t.diagnostic(JSON.stringify(verify(result, await nativeReference(t), "webgpu")));
  } finally { await browser.close(); }
});
