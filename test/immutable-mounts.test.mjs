import "./private-home.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createInterface } from "node:readline";
import { membershipClient } from "@fabric/client/discovery-enrollment";
import { PeerJobClient } from "@fabric/client/peer-jobs";
import { requestFileGrant } from "@fabric/client/file-grants";
import { membershipWire } from "@fabric/contract/membership";
import { kvmUnavailable } from "@fabric/guest/linux-image";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { mainModule as bin } from "../packages/cli/src/build-dir.ts";
import { localControl } from "../packages/cli/src/enrollment.ts";
import { checkNative } from "../packages/cli/src/local.ts";
import { startLoopbackFleet } from "../packages/cli/src/loopback-fleet.ts";
import { publishExport } from "../packages/cli/src/share.ts";
import { openSpan } from "../packages/cli/src/span-open.ts";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { buildLockProof, spanBuildUnavailable } from "../scripts/build-span.mjs";
import { needsFederationBuild } from "./built-checkout.mjs";

const built = unixSocketUnavailable || needsFederationBuild;
const lockProofAvailable = !spanBuildUnavailable();
const kvm = process.platform === "linux" && process.arch === "arm64" && !await kvmUnavailable();

for (const backend of ["wasm", "native-vm"]) {
  const skip = built || backend === "native-vm" && !kvm && "needs KVM";
  test(`two ${backend} Span members pin a read-only snapshot across live export edits`, { skip }, async t => {
    if (backend === "native-vm") {
      const image = await checkNative();
      assert.ok(image.available && image.hypervisor === "kvm", image.reason);
    }
    await using fleet = await startLoopbackFleet(t.signal);
    await fleet.join("fleet-2");
    const directory = join(fleet.directory, "input");
    await mkdir(directory);
    if (lockProofAvailable) buildLockProof(directory);
    await Promise.all([writeFile(join(directory, "first"), "first-v1\n"), writeFile(join(directory, "later"), "later-v1\n")]);

    async function publish(name, snapshot) {
      const result = await publishExport(fleet.home, { name, directory, mode: "ro", allow: "enrolled", ttlMs: 60_000,
        ...(snapshot && { snapshot: true }) });
      t.after(() => result.response.destroy());
      return result.published;
    }
    await publish("live", false);
    const { snapshot } = await publish("inputs-v1", true);
    assert.ok(snapshot);
    const [identity, { self, enrollment }] = await Promise.all([providerIdentity(fleet.home), localControl(fleet.home, "GET", "/", membershipWire.local)]);
    const grantRequest = { export: "inputs-v1", audience: identity.id, job: randomUUID(), mode: "ro" };
    await assert.rejects(requestFileGrant(self, identity, grantRequest, t.signal), /wrong snapshot/);
    await assert.rejects(requestFileGrant(self, identity, { ...grantRequest, snapshot: randomUUID() }, t.signal), /wrong snapshot/);
    await assert.rejects(requestFileGrant(self, identity, { ...grantRequest, snapshot, mode: "rw" }, t.signal), /wrong mode/);

    const span = await openSpan({ home: fleet.home, origin: "fleet-1", backend, cpus: 1, memoryMiB: 256, signal: t.signal,
      mounts: [{ export: "inputs-v1", at: "/inputs", snapshot }, { export: "live", at: "/live", mode: "ro" }] });
    try {
      const initial = await span.run("/bin/sh", ["-ec", "FABRIC_SPAN=local /bin/cat /inputs/first; FABRIC_SPAN=remote /bin/cat /inputs/first"]);
      assert.equal(initial.exitCode, 0, initial.stderr);
      assert.equal(initial.stdout, "first-v1\nfirst-v1\n");
      assert.ok(initial.processes.some(process => process.provider.name === "fleet-2" && process.argv0 === "/bin/cat"));

      await Promise.all([writeFile(join(directory, "first"), "first-v2\n"), writeFile(join(directory, "later"), "later-v2\n")]);
      const check = "cat /inputs/first /inputs/later /live/later; " +
        "if (echo unexpected >> /inputs/first) || (echo unexpected > /inputs/new); then exit 1; fi" +
        (lockProofAvailable ? "; /inputs/lockproof readonly /inputs/first" : "");
      const changed = await span.run("/bin/sh", ["-ec", 'FABRIC_SPAN=local /bin/sh -ec "$1"; FABRIC_SPAN=remote /bin/sh -ec "$1"', "sh", check]);
      assert.equal(changed.exitCode, 0, changed.stderr);
      assert.equal(changed.stdout, "first-v1\nlater-v1\nlater-v2\n".repeat(2));
      assert.equal(changed.stderr.match(/Read-only file system/gi)?.length, 4, changed.stderr);
      assert.ok(changed.processes.some(process => process.provider.name === "fleet-2" && process.argv0 === "/bin/sh"));
    } finally {
      const report = await span.close();
      assert.equal(report.error, undefined);
      assert.deepEqual(report.members.map(member => [member.provider.name, member.backend.kind, member.mounts?.find(mount => mount.at === "/inputs")]), [
        ["fleet-1", backend, { export: "inputs-v1", at: "/inputs", mode: "ro", snapshot }],
        ["fleet-2", backend, { export: "inputs-v1", at: "/inputs", mode: "ro", snapshot }],
      ]);
    }

    const member = membershipClient(enrollment, async seed => seed, identity);
    const jobs = new PeerJobClient({ key: identity });
    try {
      const [authorization, grant] = await Promise.all([
        member.grant(identity.id, "guest-jobs", t.signal),
        requestFileGrant(self, identity, { ...grantRequest, snapshot }, t.signal),
      ]);
      const outcome = await jobs.runGuest(self, authorization, { isolation: "guest", where: { kind: "provider", id: identity.id },
        command: "cat", args: ["/inputs/later"], backend, cpus: 1, memoryMiB: 256,
        mounts: [{ export: "inputs-v1", at: "/inputs//", mode: "ro", snapshot }] }, t.signal, () => {},
      { id: grantRequest.job, grants: [grant] });
      assert.equal(outcome.status, "done", JSON.stringify(outcome));
      assert.equal(outcome.exitCode, 0, outcome.stderr);
      assert.equal(outcome.stdout, "later-v1\n");
      assert.deepEqual(outcome.receipt.mounts, [{ export: "inputs-v1", at: "/inputs", mode: "ro", snapshot }]);
    } finally {
      jobs.close();
    }

    const child = spawn(process.execPath, [bin, "share", directory, "--as", "inputs-v2", "--snapshot", "--allow-all-members"],
      { env: { ...process.env, FABRIC_HOME: fleet.home }, stdio: ["ignore", "pipe", "pipe"] });
    const closed = once(child, "close");
    let shareError = "";
    child.stderr.setEncoding("utf8").on("data", text => { shareError += text; });
    t.after(async () => {
      child.kill("SIGTERM");
      await closed;
    });
    const lines = createInterface({ input: child.stdout });
    const ready = (async () => {
      for await (const line of lines) {
        const match = /^Mount this snapshot with --mount inputs-v2@([0-9a-f-]+):/.exec(line);
        if (match) return match[1];
      }
      assert.fail(shareError || "Snapshot publication closed before giving its ID");
    })();
    const next = await ready;
    lines.close();
    child.stdout.resume();
    assert.notEqual(next, snapshot);
    await assert.rejects(fleet.run(["run", "--preset", "fleet", "--mount", "inputs-v1:/inputs:ro", "--", "true"]),
      error => /Snapshot ID does not match export inputs-v1/.test(error.stderr));
    await assert.rejects(fleet.run(["run", "--preset", "fleet", "--mount", `inputs-v2@${snapshot}:/inputs`, "--", "true"]),
      error => /Snapshot ID does not match export inputs-v2/.test(error.stderr));
    await assert.rejects(fleet.run(["run", "--preset", "fleet", "--mount", `inputs-v2@${randomUUID()}:/inputs:rw`, "--", "true"]),
      error => /Snapshot mounts are read-only/.test(error.stderr));
    const { stdout, stderr } = await fleet.run(["run", "--preset", "fleet", "--cpus", "1", "--memory-mib", "256",
      "--mount", `inputs-v2@${next}:/inputs`, "--", "cat", "/inputs/first", "/inputs/later"]);
    assert.equal(stdout, "first-v2\nlater-v2\n");
    const receipt = JSON.parse(/^fabric: receipt (.+)$/m.exec(stderr)?.[1] ?? assert.fail(stderr));
    assert.deepEqual(receipt.mounts, [{ export: "inputs-v2", at: "/inputs", mode: "ro", snapshot: next }]);
  });
}
