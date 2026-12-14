import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import { parseProviderId } from "@fabric/contract";
import { sha256 } from "./snapshot.mjs";

export const archiveName = /^relay-archive-[a-f0-9]{32}$/;
const digest = /^[a-f0-9]{64}$/;
const memoryFilesystem = /^(?:devtmpfs|hugetlbfs|ramfs|tmpfs)$/;

export function archiveInputBacking(directory) {
  function backing(input) {
    const path = realpathSync(input);
    const { filesystems: [mount] } = JSON.parse(execFileSync("findmnt",
      ["--json", "--target", path, "--output", "TARGET,SOURCE,FSTYPE,MAJ:MIN"], { encoding: "utf8" }));
    const device = "/sys/dev/block/" + mount["maj:min"];
    assert.ok(existsSync(device) && !realpathSync(device).startsWith("/sys/devices/virtual/"),
      `${input} resolves to ${path} on ${mount.fstype} (${mount.source}). Stage the relay input on a local disk.`);
    return { path, mount: mount.target, filesystem: mount.fstype, device: mount.source };
  }

  const root = backing(directory);
  assert.ok(statSync(root.path).isDirectory(), root.path + " must be the relay input directory");
  const sources = [1, 2].map(id => {
    const input = join(root.path, `source-${id}.tar`);
    const source = backing(input);
    const info = statSync(source.path);
    assert.ok(source.path === input && info.isFile() && info.size > 0, input + " must be a nonempty regular archive in the relay input");
    return { id, ...source };
  });
  return { directory: root, sources };
}

export async function checkArchiveInput(topology, signal) {
  const { origin, archiveSha256 } = topology;
  assert.ok(typeof origin.relayInput === "string" && origin.relayInput.length, "Set origin.relayInput in the relay topology");
  const host = hostname();
  const machineIdSha256 = sha256(readFileSync("/etc/machine-id"));
  assert.equal(host, origin.host, "Archive input probe ran on the wrong host");
  assert.equal(machineIdSha256, origin.machineIdSha256, "Archive input probe ran on the wrong machine");
  const { directory, sources } = archiveInputBacking(origin.relayInput);
  for (const source of sources) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(source.path, { signal })) hash.update(chunk);
    source.sha256 = hash.digest("hex");
  }
  assert.deepEqual(sources.map(source => source.sha256), archiveSha256, "Disk archive source differs from pinned input");
  assert.notEqual(sources[0].sha256, sources[1].sha256, "Archive shards must contain different source bytes");
  return { input: origin.relayInput, host, machineIdSha256, directory, sources };
}

export function verifyArchiveInput(proof, topology, name) {
  assert.ok(proof, "Archive measurement requires a live origin publication from run.py");
  assert.match(proof.name, archiveName, "Archive publication needs a fresh export name");
  assert.equal(proof.name, name, "Archive publication did not match this invocation");
  assert.equal(proof.mode, "ro", "Archive publication must be read-only");
  assert.ok(parseProviderId(proof.exporter).ok, "Archive publication needs an export owner");
  assert.equal(proof.host, topology.origin.host, "Unexpected archive input host");
  assert.match(proof.machineIdSha256, digest, "Archive publication needs an origin machine ID");
  assert.equal(proof.machineIdSha256, topology.origin.machineIdSha256, "Unexpected archive input machine ID");
  assert.ok(typeof proof.input === "string" && proof.input.length, "Archive publication needs an origin input path");
  assert.equal(proof.input, topology.origin.relayInput, "Unexpected archive input path");
  for (const location of [proof.directory, ...proof.sources]) {
    assert.ok(isAbsolute(location.path) && isAbsolute(location.mount), "Archive backing needs absolute paths");
    assert.ok(typeof location.device === "string" && location.device.startsWith("/dev/") &&
      typeof location.filesystem === "string" && location.filesystem && !memoryFilesystem.test(location.filesystem),
    "Archive backing needs a local disk device and filesystem");
  }
  assert.deepEqual(proof.sources.map(source => [source.id, source.path]), [1, 2].map(id =>
    [id, join(proof.directory.path, `source-${id}.tar`)]), "Unexpected numbered archive source paths");
  const hashes = proof.sources.map(source => source.sha256);
  assert.ok(hashes.every(hash => digest.test(hash)) && hashes[0] !== hashes[1], "Expected distinct archive source digests");
  assert.deepEqual(hashes, topology.archiveSha256, "Archive publication did not verify the pinned source digests");
  return proof;
}

export function archiveMount(proof) {
  return { export: proof.name, at: "/work", mode: proof.mode };
}

export async function verifyLiveArchive(proof, home, signal) {
  const { enrolledPool } = await import("../../../packages/cli/src/enrollment.ts");
  const { listFileExports } = await import("../../../packages/client/src/file-grants.ts");
  const { providerIdentity } = await import("../../../packages/provider/src/provider-identity.ts");
  const pool = await enrolledPool(home);
  await pool.registry.refresh();
  const target = pool.registry.target(proof.exporter);
  assert.ok(target && pool.registry.list().some(view => view.state === "ready" &&
    view.capabilities.id === proof.exporter && view.capabilities.name === "origin"), "Archive publication owner is not the ready origin provider");
  const exports = await listFileExports(target, await providerIdentity(home), signal);
  assert.ok(exports.some(item => item.name === proof.name && item.mode === proof.mode && item.snapshot === undefined),
    "Archive publication is no longer live on the origin");
}

export function verifyArchiveMount(proof, report) {
  const owner = report.members.find(member => member.provider.name === "origin");
  assert.equal(owner?.provider.id, proof.exporter, "Archive publication owner differs from the origin member");
  for (const member of report.members) {
    assert.ok(parseProviderId(member.provider.id).ok, "Archive member needs a provider identity");
    assert.deepEqual(member.mounts?.filter(mount => mount.at === "/work"), [{ ...archiveMount(proof), coherent: true }],
      member.provider.name + " mounted a different archive publication");
  }
}
