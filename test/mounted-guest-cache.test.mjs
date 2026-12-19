import "./private-home.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { runMountedGuest } from "../packages/cli/src/mounted-guest.ts";

test("a Wasm guest mounts uncached only when its job needs coherent reads", async () => {
  const id = randomUUID();
  const grant = { export: "tree", mode: "rw", job: id, exporter: `SHA256:${"a".repeat(64)}`,
    url: "https://127.0.0.1:1", token: "cache-test", expiresAt: Date.now() + 60_000 };
  const job = {
    id, command: "true", args: [], cpus: 1, memoryMiB: 256,
    mounts: [{ at: "/timed", mode: "ro", grant }, { at: "/shared", mode: "rw", coherent: true, grant }],
  };
  const mounted = [];
  const stop = new Error("stop after mounting");
  const vm = {
    async mount(at, _fs, options) { mounted.push([at, options]); },
    async exec() { throw stop; },
    async stop() {},
  };
  await assert.rejects(runMountedGuest({ boot: async () => vm }, new Uint8Array(), async () => ({ async close() {} }), job, {
    signal: new AbortController().signal, onEvent() {},
  }), error => error === stop);
  assert.deepEqual(mounted, [["/timed", { readOnly: true }], ["/shared", { readOnly: false, cache: "none" }]]);
});
