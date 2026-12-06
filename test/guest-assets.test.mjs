import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readAsset, readTextAsset } from "@fabric/guest/assets";
import { hostKey, loadAddon, resolveNative } from "@fabric/guest/native";

// Keep the actual public machine, platform adapters, asset readers and native
// cache. Substitute VM creation so cancellation needs neither a guest image
// nor a running hypervisor. All HTTP requests and body reads remain real.
const fixtureKey = "guestAssets_" + randomUUID().replaceAll("-", "");
const fixture = globalThis[fixtureKey] = { boots: [], inline: [] };
const dataModule = source => "data:text/javascript," + encodeURIComponent(source);
const sdk = dataModule(`
  export { loadBytes, encodeSnapshot, decodeSnapshot } from ${JSON.stringify(import.meta.resolve("unkernel"))};
  export function createKernel(options) {
    globalThis[${JSON.stringify(fixtureKey)}].boots.push(options);
    return Promise.resolve({ stop: async () => {} });
  }
`);
const inline = dataModule(`
  export function createKernelOn(platform, options) {
    globalThis[${JSON.stringify(fixtureKey)}].inline.push(options);
    return Promise.resolve({ stop: async () => {} });
  }
`);
const nodeUrl = import.meta.resolve("@fabric/guest/node");
const webUrl = import.meta.resolve("@fabric/guest/web");
const machineUrl = import.meta.resolve("@fabric/guest/machine");
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (specifier === "#unkernel-fabric") return next(context.parentURL.endsWith("?web") ? webUrl : nodeUrl, context);
  if (specifier === "#unkernel-inline") return { url: inline, shortCircuit: true };
  if (specifier === "#unkernel-banked") return { url: sdk, shortCircuit: true };
  if (specifier === "unkernel" && [nodeUrl, webUrl, machineUrl, machineUrl + "?web"].includes(context.parentURL)) {
    return { url: sdk, shortCircuit: true };
  }
  return next(specifier, context);
} });
const machine = await import(machineUrl);
const browserMachine = await import(machineUrl + "?web");
const web = await import(webUrl);
after(() => { hooks.deregister(); delete globalThis[fixtureKey]; });

function globals(t, base, overrides = {}) {
  for (const [key, value] of Object.entries({ __webpack_public_path__: base.href,
    __UNKERNEL_BUNDLED_CPU_LIMIT__: 16, __UNKERNEL_BUNDLED_SMP_ASSET__: "unkernel-smp.wasm.gz",
    __UNKERNEL_USER_PAGE_GRANTS__: false, __UNKERNEL_BANKED_IMAGE__: null, ...overrides })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
  }
  fixture.boots.length = fixture.inline.length = 0;
}

async function server(t, handler) {
  const requests = [];
  const http = createServer((request, response) => {
    requests.push(request.url);
    handler(request, response);
  }).listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(() => new Promise(resolve => {
    http.closeAllConnections();
    http.close(resolve);
  }));
  return { base: new URL(`http://127.0.0.1:${http.address().port}/`), requests };
}

async function cache(t) {
  const directory = await mkdtemp(join(tmpdir(), "uk-cancel-assets-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function heldBody(response, closed, bytes = "partial body") {
  response.on("close", closed.resolve);
  response.writeHead(200);
  response.write(bytes);
}

function bodyReads(t, path, count = 1) {
  const reads = Array.from({ length: count }, () => Promise.withResolvers());
  const fetch = globalThis.fetch;
  let index = 0;
  t.mock.method(globalThis, "fetch", async (...args) => {
    const response = await fetch(...args);
    if (new URL(args[0]).pathname === path) {
      const reading = reads[index++];
      // Observe consumption after headers, including the SDK's stream reader.
      const arrayBuffer = response.arrayBuffer.bind(response);
      response.arrayBuffer = () => { const result = arrayBuffer(); reading.resolve(); return result; };
      const getReader = response.body.getReader.bind(response.body);
      response.body.getReader = (...options) => {
        const reader = getReader(...options), read = reader.read.bind(reader);
        reader.read = () => { const result = read(); reading.resolve(); return result; };
        return reader;
      };
    }
    return response;
  });
  return reads.map(reading => reading.promise);
}

test("already-cancelled public boots and artifact reads do not fetch or create a VM", async t => {
  globals(t, new URL("https://unused.test/"));
  const reason = new Error("already cancelled"), signal = AbortSignal.abort(reason);
  t.mock.method(globalThis, "fetch", () => assert.fail("fetch after cancellation"));
  for (const operation of [
    () => machine.boot({ signal }),
    () => browserMachine.boot({ signal }),
    () => readAsset("ignored", undefined, signal),
    () => readTextAsset("ignored", undefined, signal),
    () => web.readAsset("ignored", undefined, signal),
    () => loadAddon("tool", { signal }),
  ]) await assert.rejects(operation(), error => error === reason);
  assert.equal(fixture.boots.length + fixture.inline.length, 0);
});

test("cancelling public Node boot closes the default kernel body before VM creation", { timeout: 5000 }, async t => {
  const closed = Promise.withResolvers();
  const { base, requests } = await server(t, (_, response) => heldBody(response, closed));
  globals(t, base);
  const [reading] = bodyReads(t, "/unkernel.wasm");
  const controller = new AbortController(), reason = new Error("cancel default kernel body");
  const rejected = assert.rejects(machine.boot({ cpus: 1, signal: controller.signal }), error => error === reason);
  await reading;
  controller.abort(reason);
  await rejected;
  await closed.promise;
  assert.deepEqual(requests, ["/unkernel.wasm"]);
  assert.equal(fixture.boots.length, 0);
});

for (const options of [{ onlineCpus: 1 }, { restore: { memory: new ArrayBuffer(0) } }]) {
  test(`public ${options.restore ? "restore" : "CPU-onlining"} boot cancels an explicit kernel URL during body consumption`, { timeout: 5000 }, async t => {
    const closed = Promise.withResolvers();
    const { base } = await server(t, (_, response) => heldBody(response, closed));
    globals(t, base);
    const [reading] = bodyReads(t, "/custom.wasm");
    const controller = new AbortController(), reason = new Error("cancel explicit kernel body");
    const rejected = assert.rejects(machine.boot({ ...options, cpus: 2, kernel: new URL("custom.wasm", base), signal: controller.signal }),
      error => error === reason);
    await reading;
    controller.abort(reason);
    await rejected;
    await closed.promise;
    assert.equal(fixture.boots.length, 0);
  });
}

for (const [platform, exposed] of [["Node", machine], ["browser", browserMachine]]) {
  test(`public ${platform} inline boot cancels its default kernel body before VM creation`, { timeout: 5000 }, async t => {
    const closed = Promise.withResolvers();
    const { base } = await server(t, (_, response) => heldBody(response, closed));
    globals(t, base, { __UNKERNEL_USER_PAGE_GRANTS__: true });
    const [reading] = bodyReads(t, "/unkernel.wasm");
    const controller = new AbortController(), reason = new Error("cancel inline kernel body");
    const rejected = assert.rejects(exposed.boot({ signal: controller.signal, userPageGrant: () => true }), error => error === reason);
    await reading;
    controller.abort(reason);
    await rejected;
    await closed.promise;
    assert.equal(fixture.inline.length, 0);
  });
}

test("text assets retain cancellation through an HTTP body", { timeout: 5000 }, async t => {
  const closed = Promise.withResolvers();
  const { base } = await server(t, (_, response) => heldBody(response, closed));
  const [reading] = bodyReads(t, "/asset.txt");
  const controller = new AbortController(), reason = new Error("cancel text asset body");
  const rejected = assert.rejects(readTextAsset("asset.txt", base, controller.signal), error => error === reason);
  await reading;
  controller.abort(reason);
  await rejected;
  await closed.promise;
});

test("cancelling an addon body leaves no cached artifact and never loads native code", { timeout: 5000 }, async t => {
  const directory = await cache(t), closed = Promise.withResolvers();
  const bytes = Buffer.from("incomplete native artifact"), digest = createHash("sha256").update(bytes).digest("hex");
  const { base } = await server(t, (request, response) => {
    if (request.url.endsWith("manifest.json")) response.end(JSON.stringify({ [hostKey()]: { tool: { file: "tool.node", sha256: digest } } }));
    else heldBody(response, closed, bytes.subarray(0, 2));
  });
  const [reading] = bodyReads(t, `/native/${hostKey()}/tool.node`);
  const dlopen = t.mock.method(process, "dlopen", () => assert.fail("loading a cancelled addon"));
  const controller = new AbortController(), reason = new Error("cancel addon body");
  const rejected = assert.rejects(loadAddon("tool", { base, cache: directory, signal: controller.signal }), error => error === reason);
  await reading;
  controller.abort(reason);
  await rejected;
  await closed.promise;
  assert.equal(dlopen.mock.callCount(), 0);
  assert.deepEqual(await readdir(join(directory, digest)), []);
});

test("one cancelled native acquisition leaves a concurrent caller and its verified cache intact", { timeout: 5000 }, async t => {
  const directory = await cache(t);
  const bytes = Buffer.from("#!/bin/sh\nexit 0\n"), digest = createHash("sha256").update(bytes).digest("hex");
  const responses = [], closed = [Promise.withResolvers(), Promise.withResolvers()];
  let downloads = 0;
  const { base, requests } = await server(t, (request, response) => {
    if (request.url.endsWith("manifest.json")) response.end(JSON.stringify({ [hostKey()]: { tool: { file: "tool", sha256: digest } } }));
    else {
      const index = downloads++;
      responses.push(response);
      heldBody(response, closed[index], bytes.subarray(0, 2));
    }
  });
  const reading = bodyReads(t, `/native/${hostKey()}/tool`, 2);
  const controller = new AbortController(), reason = new Error("cancel only the first download");
  const rejected = assert.rejects(resolveNative("tool", { base, cache: directory, signal: controller.signal }), error => error === reason);
  await reading[0];
  const other = resolveNative("tool", { base, cache: directory });
  await reading[1];
  controller.abort(reason);
  await rejected;
  await closed[0].promise;
  responses[1].end(bytes.subarray(2));
  const { path } = await other;
  assert.deepEqual(await readFile(path), bytes);
  assert.deepEqual(await readdir(join(directory, digest)), ["tool"]);
  const before = await stat(path), requestCount = requests.length;
  await assert.rejects(resolveNative("tool", { base, cache: directory, signal: controller.signal }), error => error === reason);
  assert.equal(requests.length, requestCount, "an already-aborted lookup must not fetch the manifest");
  assert.equal((await stat(path)).mtimeMs, before.mtimeMs);
  assert.equal((await resolveNative("tool", { base, cache: directory })).path, path);
  assert.equal(downloads, 2, "the surviving verified artifact remains reusable");
});
