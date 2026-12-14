import assert from "node:assert/strict";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { archiveName, checkArchiveInput, verifyArchiveInput } from "./archive.mjs";
import { measurementPlan } from "./plan.mjs";

async function publish() {
  const { usesArchives } = measurementPlan(process.argv.slice(2));
  const input = createInterface({ input: process.stdin });
  const stopped = new AbortController();
  const stop = () => input.close();
  input.once("close", () => stopped.abort());
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const { value } = await input[Symbol.asyncIterator]().next();
    assert.ok(value, "Pass the publication request from run.py");
    if (!usesArchives) {
      console.log(JSON.stringify({ archiveInput: null }));
      return;
    }
    const { name, topology } = JSON.parse(value);
    assert.match(name, archiveName, "Pass a fresh archive export name");
    const proof = await checkArchiveInput(topology, stopped.signal);
    const { publishExport } = await import("../../../packages/cli/src/share.ts");
    const home = process.env.FABRIC_HOME;
    assert.ok(home, "Set FABRIC_HOME to the origin checkout's provider home");
    stopped.signal.throwIfAborted();
    const { published, response } = await publishExport(home, {
      name, directory: proof.directory.path, mode: "ro", allow: "enrolled", ttlMs: 60 * 60_000,
    });
    try {
      stopped.signal.throwIfAborted();
      assert.equal(published.directory, proof.directory.path, "Provider published a different archive directory");
      assert.equal(published.allow.kind, "enrolled", "Provider did not publish to enrolled members");
      const archiveInput = verifyArchiveInput({ ...proof, name: published.name, mode: published.mode, exporter: published.exporter },
        topology, name);
      assert.ok(!response.destroyed, "Archive publication ended before dispatch");
      const closed = once(response, "close", { signal: stopped.signal });
      response.resume();
      console.log(JSON.stringify({ archiveInput }));
      await closed;
      throw new Error("Origin provider ended the archive publication");
    } finally {
      response.destroy();
    }
  } catch (error) {
    if (!stopped.signal.aborted) throw error;
  } finally {
    input.close();
    process.stdin.pause();
  }
}

if (import.meta.main) await publish();
