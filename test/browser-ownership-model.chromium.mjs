import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { createOwnershipModel } from "../federation/ownership-model.mjs";

function corpus(seed, length) {
  return Array.from({ length }, (_, i) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return { page: seed, score: i % 2 ? 5 : -3, wrote: Boolean(i % 2) };
  });
}

async function setupTab(context, origin, hardware) {
  const tab = await context.newPage();
  await tab.goto(origin);
  await tab.evaluate(async hardware => {
    const { openBrowserOwnershipModel } = await import("/browser-ownership-model.mjs");
    let device = null;
    if (hardware) {
      const adapter = await navigator.gpu?.requestAdapter();
      if (!adapter || adapter.info.isFallbackAdapter !== false) throw new Error("Hardware WebGPU unavailable");
      device = await adapter.requestDevice();
    }
    globalThis.openNamed = opts => openBrowserOwnershipModel("compiler", { ...opts, device });
  }, hardware);
  return tab;
}

for (const hardware of [false, true]) {
  test(`serialized training survives tab and browser restarts (${hardware ? "WebGPU" : "CPU"})`,
    { skip: hardware && process.env.OWNERSHIP_WEBGPU !== "1", timeout: 60000 }, async t => {
      const scripts = new Map();
      for (const file of ["browser-ownership-model.mjs", "ownership-model.mjs"]) {
        scripts.set("/" + file, await readFile(new URL("../federation/" + file, import.meta.url)));
      }
      const server = createServer((req, res) => {
        const source = scripts.get(req.url);
        res.writeHead(200, { "content-type": source ? "text/javascript" : "text/html" });
        res.end(source ?? "<!doctype html><title>Ownership persistence test</title>");
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const origin = "http://127.0.0.1:" + server.address().port;
      const profile = await mkdtemp(join(tmpdir(), "ownership-chromium-"));
      const launch = () => chromium.launchPersistentContext(profile, {
        channel: process.env.CHROME_CHANNEL || (hardware ? "chrome" : undefined),
        args: hardware ? ["--enable-unsafe-webgpu", ...(process.platform === "darwin" ? ["--use-angle=metal"] : [])] : [],
      });
      let context;
      t.after(async () => {
        try { await context?.close(); } finally {
          await new Promise(resolve => server.close(resolve));
          await rm(profile, { recursive: true, force: true });
        }
      });
      context = await launch();
      const a = await setupTab(context, origin, hardware);
      const b = await setupTab(context, origin, hardware);
      const open = tab => tab.evaluate(async () => { globalThis.model = await openNamed(); return model.backend; });
      const weights = tab => tab.evaluate(async () => [...await model.exportWeights()]);
      const first = corpus(8, 90), second = corpus(1007, 370), held = corpus(5507, 128);
      const score = tab => tab.evaluate(async held => {
        const values = await model.predict(held);
        return values.reduce((sum, p, i) => sum + (p - Number(held[i].wrote)) ** 2, 0) / values.length;
      }, held);
      assert.equal(await open(a), hardware ? "webgpu" : "cpu");
      const baseline = await score(a);
      await b.evaluate(() => { globalThis.opening = openNamed(); });
      await b.waitForFunction(async () => (await navigator.locks.query()).pending
        .some(lock => lock.name === "unkernel-fabric-ownership/compiler"));
      await a.evaluate(batch => model.train(batch), first);
      const committed = await weights(a);
      const middle = await score(a);
      assert.equal(await a.evaluate(async () => {
        const original = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (...args) {
          const req = original.apply(this, args);
          this.transaction.abort();
          return req;
        };
        try {
          await model.train([{ page: 11, score: 3, wrote: true }]);
          return false;
        } catch { return true; } finally { IDBObjectStore.prototype.put = original; }
      }), true);
      assert.deepEqual(await weights(a), committed);
      await a.evaluate(() => model.dispose());
      await b.evaluate(async () => { globalThis.model = await opening; });
      assert.deepEqual(await weights(b), committed);
      const final = await b.evaluate(async batch => {
        const trained = model.train(batch);
        const result = model.exportWeights();
        await trained;
        return [...await result];
      }, second);
      await b.close();
      await context.close();
      context = await launch();
      const reopened = await setupTab(context, origin, hardware);
      await open(reopened);
      assert.deepEqual(await weights(reopened), final);
      const end = await score(reopened);
      assert.ok(baseline === 0.25 && baseline > middle && middle > end, JSON.stringify({ baseline, middle, end }));

      const reference = await createOwnershipModel({ device: null });
      await reference.train([...first, ...second]);
      const referenceWeights = await reference.exportWeights();
      assert.ok(final.every((value, i) => Math.abs(value - referenceWeights[i]) < 2e-5));
      await reference.dispose();
      const keys = await reopened.evaluate(() => new Promise((resolve, reject) => {
        const opening = indexedDB.open("unkernel-fabric-ownership", 1);
        opening.onerror = () => reject(opening.error);
        opening.onsuccess = () => {
          const db = opening.result;
          const request = db.transaction("models").objectStore("models").getAllKeys();
          request.onsuccess = () => { db.close(); resolve(request.result); };
          request.onerror = () => { db.close(); reject(request.error); };
        };
      }));
      assert.deepEqual(keys, ["compiler"]);
      await reopened.evaluate(() => model.dispose());
      t.diagnostic(JSON.stringify({ baseline, middle, end, labels: first.length + second.length }));
    });
}
