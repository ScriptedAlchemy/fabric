import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { guestReceiptMismatch } from "@fabric/client/peer-jobs";
import { SpanFrameReader, spanFrameParts } from "@fabric/contract/span";
import { providerCapabilities } from "../../contract/test/fixtures.ts";
import { openFleetSpan, rootCommand } from "../src/span.ts";

const provider = { id: providerCapabilities.id, name: "member" };
const wire = frame => Buffer.concat(spanFrameParts(frame));
const stats = { userMs: 1, systemMs: 1, elapsedMs: 2, maxRssKiB: 64 };

/**
 * A fleet whose one job plays the Span agent: it says hello, runs the root command to a zero exit, and settles with
 * `outcome` once the span closes it. That is the shape of a guest lost after its root succeeded.
 */
function fleetEndingWith(outcome) {
  const submissions = [];
  return { submissions, async schedule(_, { signal, onEvent, onStdin, span }) {
    submissions.push(outcome);
    const stdout = frame => onEvent({ type: "output", stream: "stdout", data: wire(frame) });
    const closed = Promise.withResolvers();
    let loaded = false;
    signal.addEventListener("abort", () => closed.resolve({ outcome: { status: "killed", signal: 9 } }), { once: true });
    onEvent({ type: "accepted" });
    onStdin({
      async write(bytes) {
        if (!loaded) {
          loaded = true;
          await stdout({ t: "hello", member: "member-linux", cpus: 1, kernel: "7.3.4", arch: "aarch64" });
          if (span) await stdout({ t: "links-ready" });
          return;
        }
        const frames = [];
        const reader = new SpanFrameReader();
        reader.push(Buffer.from(bytes), frame => frames.push(frame));
        reader.finish();
        for (const frame of frames) {
          if (frame.t !== "spawn" || !frame.supervise) continue;
          await stdout({ t: "stats", id: frame.id, ...stats });
          await stdout({ t: "exit", id: frame.id, status: 0 });
        }
      },
      async end() { closed.resolve({ outcome }); },
    });
    return closed.promise;
  } };
}

async function runSpan(t, outcome) {
  const fleet = fleetEndingWith(outcome);
  // A named session's one native member keeps its scratch on its own disk, so no export is published.
  const span = await openFleetSpan(fleet, { agent: new Uint8Array(1), wasmOnly: new Set() }, [provider], provider.id,
    { size: {} }, { home: "unused", mounts: [], deadlineAt: performance.now() + 60_000, backend: "native-vm" },
    { signal: t.signal }, {});
  const [{ exit }, report] = await Promise.all([span.run(rootCommand({ command: ["/bin/true"] }), {}), span.close()]);
  // The CLI's own composition of the two, as runFleetSpan reports it.
  const result = { exit: report.error ? { error: report.error } : exit, ...report };
  return { fleet, result };
}

// Nothing in this reason says "receipt" or "mismatch", so only the structured outcome can mark it uncertain.
const neutral = "provider went quiet";

test("a zero root cannot mask a guest the provider lost or could not account for while the span drained", async t => {
  for (const outcome of [
    { status: "lost", provider: provider.id, reason: neutral },
    { status: "unknown", provider: provider.id, reason: neutral },
    { status: "lost", provider: provider.id, reason: guestReceiptMismatch },
  ]) {
    const { fleet, result } = await runSpan(t, outcome);
    assert.match(result.exit.error ?? "", new RegExp(`${outcome.status} · ${outcome.reason}`), outcome.reason);
    assert.equal(result.members[0].warning, undefined, outcome.status);
    assert.equal(fleet.submissions.length, 1, "a lost member is never replayed");
  }
});

test("a confirmed nonzero member exit during drain stays a warning beside the root's status", async t => {
  for (const outcome of [{ status: "done", exitCode: 3 }, { status: "killed", signal: 9 }]) {
    const { fleet, result } = await runSpan(t, { ...outcome, receipt: { kind: "guest" }, stdout: "", stderr: "" });
    assert.deepEqual(result.exit, { status: 0 });
    assert.match(result.members[0].warning, outcome.status === "done" ? /exit 3/ : /killed 9/);
    assert.equal(fleet.submissions.length, 1);
  }
});
