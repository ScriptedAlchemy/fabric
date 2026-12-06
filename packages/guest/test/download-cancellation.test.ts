import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import test, { after } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { KernelSnapshot } from "unkernel";
import { readAsset, readTextAsset } from "../src/assets.ts";
import type { PlatformBootOptions } from "../src/boot-options.ts";
import { boot as nodeBoot } from "../src/node.ts";
import { boot as webBoot, readAsset as readWebAsset } from "../src/web.ts";

// The exposes use build-time aliases. Keep their real asset loading paths, but
// fail explicitly if a cancelled download ever reaches the inline guest engine.
const guestSource = new URL("../src/", import.meta.url).href;
const aliases = new Map([
  ["#unkernel-fabric", new URL("../src/node.ts", import.meta.url).href],
  ["#unkernel-saved-state", "data:text/javascript,export default 'saved.bin'"],
  ["#unkernel-inline", "data:text/javascript,export function createKernelOn() { throw new Error('cancelled download started a guest'); }"],
]);
const hooks = registerHooks({ resolve(specifier, context, next) {
  const url = context.parentURL?.startsWith(guestSource) ? aliases.get(specifier) : undefined;
  return url ? { url, shortCircuit: true } : next(specifier, context);
} });
after(() => hooks.deregister());
const machine = await import("../src/machine.ts");
const saved = await import("../src/saved-machine.ts");

const definedGlobals = new WeakMap<TestContext, Set<string>>();
function defineGlobal(t: TestContext, name: string, value: unknown) {
  let names = definedGlobals.get(t);
  if (!names) definedGlobals.set(t, names = new Set());
  if (!names.has(name)) {
    names.add(name);
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  Object.defineProperty(globalThis, name, { value, configurable: true });
}

async function within<T>(promise: Promise<T>): Promise<T> {
  const controller = new AbortController();
  try {
    return await Promise.race([promise, delay(1000, undefined, { signal: controller.signal })
      .then(() => { throw new Error("download did not release its connection promptly"); })]);
  } finally { controller.abort(); }
}

async function stalledServer(t: TestContext, status = 200) {
  const requested = Promise.withResolvers<void>(), disconnected = Promise.withResolvers<void>();
  const server = createServer((_request, response) => {
    response.once("close", disconnected.resolve);
    if (status !== 200) response.writeHead(status).write("unfinished error response");
    requested.resolve();
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); return server[Symbol.asyncDispose](); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { base: new URL(`http://127.0.0.1:${address.port}/`), requested: requested.promise, disconnected: disconnected.promise };
}

async function cancelledDownload(t: TestContext, start: (base: URL, signal: AbortSignal) => Promise<unknown>) {
  const server = await stalledServer(t);
  defineGlobal(t, "__webpack_public_path__", server.base.href);
  const controller = new AbortController(), reason = new Error("stop downloading guest assets");
  const operation = start(server.base, controller.signal);
  operation.catch(() => {});
  await within(Promise.race([server.requested, operation.then(() => assert.fail("operation did not request its asset"))]));
  controller.abort(reason);
  await assert.rejects(within(operation), error => error === reason || error instanceof Error && error.cause === reason);
  await within(server.disconnected);
}

test("pre-aborted Node and browser boots stop before resolving bundled assets", async () => {
  const reason = new Error("boot cancelled before asset resolution");
  for (const boot of [nodeBoot, webBoot]) {
    await assert.rejects(boot(undefined, { cpus: 1, signal: AbortSignal.abort(reason) }), error => error === reason);
  }
});

test("Node boot cancels its bundled kernel download", { timeout: 3000 }, async t => {
  defineGlobal(t, "__UNKERNEL_BUNDLED_CPU_LIMIT__", 1);
  await cancelledDownload(t, (_base, signal) => nodeBoot(undefined, { cpus: 1, signal }));
});

test("local restore and CPU-online boot cancel explicit kernel URL downloads", { timeout: 4000 }, async t => {
  const restore: KernelSnapshot = { version: 1, fingerprint: "cancel-before-restore", memory64: false,
    memory: new Uint8Array(65536), monotonicMs: 0, consoleSize: 0, input: new Uint8Array(), disks: [], devices: {} };
  const options: PlatformBootOptions[] = [{ restore }, { cpus: 2, onlineCpus: 1 }];
  for (const option of options) {
    await cancelledDownload(t, (base, signal) => nodeBoot(new URL("kernel.wasm", base), { ...option, signal }));
  }
});

test("a grant-enabled boot cancels its inline kernel download", { timeout: 3000 }, async t => {
  defineGlobal(t, "__UNKERNEL_USER_PAGE_GRANTS__", true);
  await cancelledDownload(t, (_base, signal) => machine.boot({ signal, cpus: 1, userPageGrant: () => true }));
});

test("saved-state loading and resume cancel the snapshot download", { timeout: 4000 }, async t => {
  for (const start of [saved.load, saved.resume]) {
    await cancelledDownload(t, (_base, signal) => start({ signal }));
  }
});

test("Node and browser asset readers cancel their downloads", { timeout: 5000 }, async t => {
  for (const read of [readAsset, readTextAsset, readWebAsset]) {
    await cancelledDownload(t, (base, signal) => read("asset", base, signal));
  }
});

test("Node and browser asset readers close failed HTTP response bodies", { timeout: 4000 }, async t => {
  for (const read of [readAsset, readWebAsset]) {
    const server = await stalledServer(t, 404);
    defineGlobal(t, "__webpack_public_path__", server.base.href);
    await assert.rejects(read("missing", server.base), /HTTP 404/);
    await within(server.disconnected);
  }
});
