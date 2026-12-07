import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApplicationFabric } from "@fabric/application";
import { createHttpApplicationHost, serveApplicationHost } from "@fabric/application/http";
import { createWorkerApplicationHost } from "@fabric/application/worker";
import { createDemoHost } from "./host.mjs";
import { buildApplicationRelease, publisher } from "./release.mjs";

export async function applicationSmoke() {
  const directory = await mkdtemp(join(tmpdir(), "fabric-application-demo-"));
  const cleanups = [];
  try {
    const firstDirectory = join(directory, "first");
    const secondDirectory = join(directory, "second");
    const first = await buildApplicationRelease(firstDirectory, "first");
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
      name: "counter", capability: "demo.counter", placement: { host: "local" }, resources: { state: "state" },
    });
    assert.equal(await counter.invoke("add", 4), 4);
    assert.equal(await counter.invoke("add", 3), 7);
    assert.equal(counter.local.state, local.state);
    const summary = await fabric.create({
      name: "summary", capability: "demo.summary", placement: { with: "counter" }, dependencies: { counter: "counter" },
    });
    assert.equal(summary.local.counter, counter.local, "colocated dependencies are the original objects");
    assert.deepEqual({ ...await summary.invoke("read", null) }, { count: 7, release: "first" });
    await assert.rejects(counter.close(), /required|dependent|in use/i);

    const workerCounter = await fabric.create({
      name: "worker-counter", capability: "demo.counter", placement: { host: "worker" }, resources: { state: "state" },
    });
    assert.equal(await workerCounter.invoke("add", 11), 11);
    const crossHost = await fabric.create({
      name: "worker-summary", capability: "demo.summary", placement: { host: "local" }, dependencies: { counter: "worker-counter" },
    });
    assert.deepEqual({ ...await crossHost.invoke("read", null) }, { count: 11, release: "first" });

    const httpCounter = await fabric.create({
      name: "http-counter", capability: "demo.counter", placement: { host: "server" }, resources: { state: "state" },
    });
    assert.equal(await httpCounter.invoke("add", 13), 13);
    httpCounter.detach();
    const reconnect = await createHttpApplicationHost({ url: server.url, token, id: "server" });
    cleanups.push(() => reconnect.dispose());
    const observer = createApplicationFabric({ hosts: [reconnect] });
    cleanups.push(() => observer.dispose());
    const attached = await observer.attach({ host: "server", name: "http-counter" });
    assert.equal(await attached.invoke("read", null), 13);
    await observer.dispose();
    assert.equal(await http.invoke("http-counter", "read", null), 13, "ending an observer leaves the service alive");

    await local.gate.adopt(secondDirectory);
    const replacement = await fabric.create({
      name: "summary-v2", capability: "demo.summary", placement: { host: "local" }, dependencies: { counter: "counter" },
    });
    assert.equal(counter.info.release, first.digest);
    assert.equal(replacement.info.release, second.digest);
    assert.deepEqual({ ...await summary.invoke("read", null) }, { count: 7, release: "first" });
    assert.deepEqual({ ...await replacement.invoke("read", null) }, { count: 7, release: "second" });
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
