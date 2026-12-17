import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdir, readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApplicationFabric } from "@fabric/application";
import { createHttpApplicationHost, serveApplicationHost } from "@fabric/application/http";
import { createWorkerApplicationHost } from "@fabric/application/worker";
import { Counter, Summary } from "./src/api.js";
import { createDemoHost } from "./host.mjs";
import { buildApplicationRelease, publisher } from "./release.mjs";

async function bundleSource(directory) {
  const files = await readdir(directory, { recursive: true });
  const chunks = [];
  for (const file of files) {
    if (typeof file !== "string" || !file.endsWith(".js")) continue;
    chunks.push(await readFile(join(directory, file), "utf8"));
  }
  return chunks.join("\n");
}

export async function applicationSmoke() {
  const directory = await mkdtemp(join(tmpdir(), "fabric-application-demo-"));
  const cleanups = [];
  try {
    const firstDirectory = join(directory, "first");
    const secondDirectory = join(directory, "second");
    const first = await buildApplicationRelease(firstDirectory, "first");
    const bundled = await bundleSource(firstDirectory);
    assert.equal(bundled.includes("createApplicationFabric"), false, "a release bundle does not include the host coordinator");
    assert.equal(bundled.includes("node:worker_threads"), false, "a release bundle does not include the worker host");
    assert.equal(bundled.includes("node:tls"), false, "a release bundle does not include TLS membership");
    const second = await buildApplicationRelease(secondDirectory, "second");
    const pins = [first, second].map(release => ({ publisher, artifactManifest: release.digest }));
    const local = await createDemoHost({ id: "local", directory: firstDirectory, cache: join(directory, "local-cache"), pins });
    cleanups.push(() => local.host.dispose());
    const serverHost = await createDemoHost({ id: "server", directory: firstDirectory, cache: join(directory, "server-cache"), pins });
    cleanups.push(() => serverHost.host.dispose());
    const token = randomBytes(32).toString("hex");
    const server = await serveApplicationHost({ host: serverHost.host, token });
    cleanups.push(() => server.close());
    const http = await createHttpApplicationHost({ url: server.url, token, id: "server" });
    cleanups.push(() => http.dispose());
    const worker = await createWorkerApplicationHost({
      module: new URL("./host.mjs", import.meta.url), id: "worker",
      data: { id: "worker", directory: firstDirectory, cache: join(directory, "worker-cache"), pins },
    });
    cleanups.push(() => worker.dispose());
    const fabric = createApplicationFabric({ hosts: [local.host, worker, http] });
    cleanups.push(() => fabric.dispose());

    const counter = await fabric.create({
      name: "counter", contract: Counter, placement: { host: "local" }, resources: { state: "state" },
    });
    assert.equal(Counter.accepts(counter.info.descriptor), true);
    assert.equal(await counter.add(4), 4);
    assert.equal(await counter.add(3), 7);
    assert.equal(await counter.read(null), 7);
    assert.deepEqual(await Array.fromAsync(counter.countdown(3)), [7, 6, 5]);
    assert.equal(counter.local.state, local.state);
    const summary = await fabric.create({
      name: "summary", contract: Summary, placement: { with: "counter" }, dependencies: { counter: "counter" },
    });
    assert.equal(Summary.accepts(summary.info.descriptor), true);
    assert.equal(summary.local.counter, counter.local, "colocated dependencies are the original objects");
    assert.deepEqual({ ...await summary.read(null) }, { count: 7, release: "first" });
    await assert.rejects(counter.close(), /required|dependent|in use/i);

    const workerCounter = await fabric.create({
      name: "worker-counter", contract: Counter, placement: { host: "worker" }, resources: { state: "state" },
    });
    assert.equal(await workerCounter.add(11), 11);
    assert.deepEqual(await Array.fromAsync(workerCounter.countdown(2)), [11, 10]);
    const crossHost = await fabric.create({
      name: "worker-summary", contract: Summary, placement: { host: "local" }, dependencies: { counter: "worker-counter" },
    });
    assert.deepEqual({ ...await crossHost.read(null) }, { count: 11, release: "first" });

    const httpCounter = await fabric.create({
      name: "http-counter", contract: Counter, placement: { host: "server" }, resources: { state: "state" },
    });
    assert.equal(await httpCounter.add(13), 13);
    httpCounter.detach();
    const reconnect = await createHttpApplicationHost({ url: server.url, token, id: "server" });
    cleanups.push(() => reconnect.dispose());
    const observer = createApplicationFabric({ hosts: [reconnect] });
    cleanups.push(() => observer.dispose());
    const attached = await observer.attach({ host: "server", name: "http-counter" }, Counter);
    assert.equal(Counter.accepts(attached.info.descriptor), true);
    assert.equal(await attached.read(null), 13);
    assert.deepEqual(await Array.fromAsync(attached.countdown(2)), [13, 12]);
    await observer.dispose();
    assert.equal(await http.invoke("http-counter", "read", null), 13, "ending an observer leaves the service alive");

    await local.gate.adopt(secondDirectory);
    const replacement = await fabric.create({
      name: "summary-v2", contract: Summary, placement: { host: "local" }, dependencies: { counter: "counter" },
    });
    assert.equal(counter.info.release, first.digest);
    assert.equal(replacement.info.release, second.digest);
    assert.deepEqual({ ...await summary.read(null) }, { count: 7, release: "first" });
    assert.deepEqual({ ...await replacement.read(null) }, { count: 7, release: "second" });
    await assert.rejects(counter.add("invalid"), /integer|number|input/i);
    await assert.rejects(counter.invoke("add", "invalid"), /integer|number|input/i);
    await fabric.dispose();
    assert.equal(local.state.closed, 1);
    assert.equal(serverHost.state.closed, 1);
    console.log("Application fabric passed: local objects, worker calls, HTTP loopback reattachment, pinned releases, and dependency teardown.");
    return { first: first.digest, second: second.digest };
  } finally {
    const failures = [];
    for (const close of cleanups.reverse()) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    await rm(directory, { recursive: true, force: true });
    if (failures.length) throw new AggregateError(failures, "Application demo cleanup failed");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await applicationSmoke();
