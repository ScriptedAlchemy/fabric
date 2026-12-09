import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rstest, test } from "@rstest/core";
import * as Effect from "effect/Effect";
// Initialize the runtime's Node loader before installing the DOM test doubles.
import "../../../packages/client/src/remote.ts";

let browserApi, currentFetch;
const fetchFixture = (...args) => currentFetch(...args);

async function browser(t) {
  class ServiceWorkerContainer extends EventTarget {
    controller = {};
    messages = new Set();
    registrations = 0;
    register = async () => { this.registrations++; };
    addEventListener(name, listener, options) {
      if (name === "message") this.messages.add(listener);
      return super.addEventListener(name, listener, options);
    }
    removeEventListener(name, listener, options) {
      if (name === "message") this.messages.delete(listener);
      return super.removeEventListener(name, listener, options);
    }
  }
  const serviceWorker = new ServiceWorkerContainer();
  function replace(name, value) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, writable: true, configurable: true });
    t.onTestFinished(() => descriptor ? Object.defineProperty(globalThis, name, descriptor) : delete globalThis[name]);
  }
  replace("navigator", { serviceWorker });
  replace("location", new URL("https://browser.test/"));
  replace("document", { createElement: () => ({}) });
  currentFetch = async url => {
    let file;
    const message = new Event("message");
    Object.assign(message, { data: { type: "unkernel-disk-read", path: new URL(url).pathname },
      ports: [{ postMessage(value) { file = value; } }] });
    serviceWorker.dispatchEvent(message);
    return file ? new Response(file) : new Response(null, { status: 404 });
  };
  replace("fetch", fetchFixture);

  const key = "browserRemote_" + randomUUID().replaceAll("-", "");
  const exit = Promise.withResolvers();
  const fixture = { async read() {
    const response = await fetch(new URL("later.bin", fixture.base));
    if (!response.ok) throw new Error("local asset disappeared");
    return response.text();
  } };
  const vm = { exited: exit.promise, read: () => fixture.read(), stop() { exit.resolve({ code: 0 }); return exit.promise; } };
  fixture.module = { read: () => fixture.read(), async boot() { await fixture.read(); return vm; } };
  replace(key, fixture);
  const manifest = { metaData: { globalName: key + "_container", buildInfo: { buildVersion: "1" },
    remoteEntry: { path: "", name: "remoteEntry.js", type: "script" }, publicPath: "auto" },
    remotes: [], shared: [], exposes: ["machine", "example"].map(name => ({ name, path: "./" + name,
      assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } } })) };
  const entry = `module.exports = {
    init(_, __, options) {
      globalThis[${JSON.stringify(key)}].base = options.plugins.find(p => p.name === "unkernel_asset_base").assetBase;
    },
    async get() { return () => globalThis[${JSON.stringify(key)}].module; },
  };`;
  const files = [["mf-manifest.json", JSON.stringify(manifest)], ["remoteEntry.js", entry], ["later.bin", "still available"]]
    .map(([name, text]) => Object.assign(new File([text], name), { webkitRelativePath: "remote/" + name }));
  browserApi ??= import("../../../packages/client/src/browser.ts");
  return { files, serviceWorker, vm, fixture, ...await browserApi };
}

test("cancelling the boot signal after startup keeps the mounted assets until scope close", async t => {
  const { files, serviceWorker, browserMachine } = await browser(t);
  const controller = new AbortController();
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const guest = yield* browserMachine(files, { signal: controller.signal });
    controller.abort();
    assert.equal(yield* Effect.promise(() => guest.read()), "still available");
    assert.equal(serviceWorker.messages.size, 1);
  })));
  assert.equal(serviceWorker.messages.size, 0);
});

test("an exposed directory module retains assets until its explicit lifetime is cancelled", async t => {
  const { files, serviceWorker, loadBrowserRemote } = await browser(t);
  const controller = new AbortController();
  const module = await loadBrowserRemote(files, "example", { signal: controller.signal });
  assert.equal(await module.read(), "still available");
  assert.equal(serviceWorker.messages.size, 1);
  controller.abort();
  assert.equal(serviceWorker.messages.size, 0);
});

test("a directory load cancelled before mounting registers no worker or listener", async t => {
  const { files, serviceWorker, loadBrowserRemote } = await browser(t);
  const reason = new Error("already cancelled");
  await assert.rejects(loadBrowserRemote(files, "example", { signal: AbortSignal.abort(reason) }), error => error === reason);
  assert.equal(serviceWorker.registrations, 0);
  assert.equal(serviceWorker.messages.size, 0);
});

test("cancelling while waiting for service-worker control removes the mount listener", async t => {
  const { files, serviceWorker, loadBrowserRemote } = await browser(t);
  serviceWorker.controller = null;
  const registered = Promise.withResolvers();
  serviceWorker.register = async () => { registered.resolve(); };
  const controller = new AbortController();
  const loading = loadBrowserRemote(files, "example", { signal: controller.signal });
  await registered.promise;
  controller.abort();
  await assert.rejects(loading, { name: "AbortError" });
  assert.equal(serviceWorker.messages.size, 0);
});

test("a failed directory boot removes its mount listener", async t => {
  const { files, serviceWorker, fixture, browserMachine } = await browser(t);
  fixture.module.boot = async () => { throw new Error("boot failed"); };
  await assert.rejects(Effect.runPromise(Effect.scoped(browserMachine(files))), /boot failed/);
  assert.equal(serviceWorker.messages.size, 0);
});

test("a guest that finishes booting after cancellation is stopped without retaining its mount", async t => {
  const { files, serviceWorker, fixture, vm, browserMachine } = await browser(t);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  fixture.module.boot = () => { started.resolve(); return release.promise; };
  const stopped = rstest.spyOn(vm, "stop");
  const controller = new AbortController();
  const booting = Effect.runPromise(Effect.scoped(browserMachine(files, { signal: controller.signal })));
  await started.promise;
  controller.abort();
  await assert.rejects(booting, { name: "AbortError" });
  assert.equal(serviceWorker.messages.size, 0);
  release.resolve(vm);
  await vm.exited;
  assert.equal(stopped.mock.calls.length, 1);
});

test("cancellation during the directory guest handoff stops the guest and removes its mount", async t => {
  const { files, serviceWorker, fixture, vm, browserMachine } = await browser(t);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  fixture.module.boot = () => { started.resolve(); return release.promise; };
  const stopped = rstest.spyOn(vm, "stop");
  const controller = new AbortController();
  const booting = Effect.runPromise(Effect.scoped(browserMachine(files, { signal: controller.signal })));
  const rejected = assert.rejects(booting, { name: "AbortError" });
  await started.promise;
  release.resolve(vm);
  queueMicrotask(() => controller.abort());
  await rejected;
  await new Promise(setImmediate);
  assert.equal(stopped.mock.calls.length, 1);
  assert.equal(serviceWorker.messages.size, 0);
});

test("a scoped Effect owns the directory guest through exit", async t => {
  const { files, serviceWorker, vm } = await browser(t);
  const { browserMachine } = await import("../../../packages/client/src/browser.ts");
  const stopped = rstest.spyOn(vm, "stop");
  const value = await Effect.runPromise(Effect.scoped(Effect.flatMap(browserMachine(files), guest =>
    Effect.promise(() => guest.read()))));
  assert.equal(value, "still available");
  assert.equal(stopped.mock.calls.length, 1);
  assert.equal(serviceWorker.messages.size, 0);
});

test("interrupting a scoped browser boot disposes a late guest", async t => {
  const { files, serviceWorker, fixture, vm } = await browser(t);
  const { browserMachine } = await import("../../../packages/client/src/browser.ts");
  const started = Promise.withResolvers(), late = Promise.withResolvers();
  fixture.module.boot = () => { started.resolve(); return late.promise; };
  const stopped = rstest.spyOn(vm, "stop");
  const controller = new AbortController();
  const task = Effect.runPromise(Effect.scoped(browserMachine(files)), { signal: controller.signal });
  await started.promise;
  controller.abort();
  await assert.rejects(task);
  assert.equal(serviceWorker.messages.size, 0);
  late.resolve(vm);
  await vm.exited;
  assert.equal(stopped.mock.calls.length, 1);
});
