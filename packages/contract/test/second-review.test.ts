import assert from "node:assert/strict";
import test from "node:test";
import * as contract from "../src/index.ts";
import type { ParseResult, ProviderView } from "../src/index.ts";
import { artifactManifest, capabilityDescriptor, doneOutcome, guestJob, offer, processJob, providerCapabilities } from "./fixtures.ts";

function parsed<T>(result: ParseResult<T>): T {
  assert.equal(result.ok, true, result.ok ? undefined : result.error.message);
  return result.value;
}

function rejects(result: ParseResult<unknown>, path: string) {
  assert.equal(result.ok, false);
  assert.equal(result.error.path, path);
}

test("streaming responses expose a line reader over byte chunks", () => {
  assert.equal(typeof Reflect.get(contract, "readLines"), "function");
});

test("outcomes accept 1 MiB of output per stream and report truncation", () => {
  const stdout = "x".repeat(1_048_576);
  const stderr = "\0".repeat(1_048_576);
  const done = { ...doneOutcome, stdout, stderr, truncated: { stdout: true, stderr: false } };
  assert.deepEqual(contract.parseJobOutcome(done), { ok: true, value: done });
  rejects(contract.parseJobOutcome({ ...done, stdout: stdout + "x" }), "$.stdout");
  rejects(contract.parseJobOutcome({ ...done, stderr: stderr + "x" }), "$.stderr");
});

test("artifact exposes use the Module Federation name grammar", () => {
  for (const expose of ["run", "./", "./a//b", "./a/../b", "./with space", "./run\n"]) {
    rejects(contract.parseArtifactManifest({
      ...artifactManifest, capabilities: { "fabric.run": { expose, contract: 1 } },
    }), "$.capabilities.fabric.run.expose");
  }
});

test("manifest capability IDs use the descriptor grammar", () => {
  rejects(contract.parseArtifactManifest({
    ...artifactManifest, capabilities: { "9bad": { expose: "./run", contract: 1 } },
  }), "$.capabilities.9bad");
});

test("a manifest file cannot also be a parent directory", () => {
  const file = { ...artifactManifest.files[0]!, bytes: 0 };
  const child = { ...file, path: file.path + "/nested" };
  parsed(contract.parseArtifactManifest({ ...artifactManifest, files: [file] }));
  for (const files of [[file, child], [child, file]]) {
    rejects(contract.parseArtifactManifest({ ...artifactManifest, files }), "$.files[1].path");
  }
});

test("schema validation rejects an unparsed mixed schema", () => {
  const mixed = { type: "string" as const, enum: ["one"] };
  rejects(Reflect.apply(contract.validateAgainstSchema, undefined, [mixed, "two"]), "$.enum");
});

test("schema validation returns a parse error for a proxy schema", () => {
  const schema = new Proxy({ type: "string" }, {
    get() { throw new Error("schema getter"); },
  });
  rejects(Reflect.apply(contract.validateAgainstSchema, undefined, [schema, "two"]), "$");
});

test("verb input errors precede a malformed output schema", () => {
  const output = { get type() { throw new Error("output getter"); } };
  const descriptor = {
    ...capabilityDescriptor,
    verbs: [{ ...capabilityDescriptor.verbs[0]!, input: { type: 4 }, output }],
  };
  rejects(contract.parseCapabilityDescriptor(descriptor), "$.verbs[0].input.type");
});

test("mount destinations normalize before uniqueness checks", () => {
  const mounts = [
    { export: "one", at: "/mnt/cache", mode: "ro" },
    { export: "two", at: "/mnt//cache/", mode: "rw" },
  ];
  rejects(contract.parseJob({ ...guestJob, mounts }), "$.mounts[1].at");
  const job = parsed(contract.parseJob({ ...guestJob, mounts: [mounts[1]] }));
  assert.equal(job.mounts?.[0]?.at, "/mnt/cache");
});

test("a mount may ask for coherent reads and nothing else", () => {
  const mount = { export: "one", at: "/work", mode: "rw" };
  assert.equal(parsed(contract.parseJob({ ...guestJob, mounts: [{ ...mount, coherent: true }] })).mounts?.[0]?.coherent, true);
  assert.equal(Object.hasOwn(parsed(contract.parseJob({ ...guestJob, mounts: [mount] })).mounts?.[0] ?? {}, "coherent"), false);
  for (const coherent of [false, "yes", 1]) rejects(contract.parseJob({ ...guestJob, mounts: [{ ...mount, coherent }] }), "$.mounts[0].coherent");
});

test("mount destinations reject paths the SDK cannot mount", () => {
  for (const at of ["/", "///", "/mnt/a,b", "/mnt/./a", "/mnt/../a", "/mnt/a\0b"]) {
    rejects(contract.parseJob({
      ...guestJob, mounts: [{ export: "one", at, mode: "ro" }],
    }), "$.mounts[0].at");
  }
});

test("workspace child path segments are limited to 255 characters", () => {
  parsed(contract.parseWorkspacePath(`/workspace/rspack/${"a".repeat(255)}`));
  rejects(contract.parseWorkspacePath(`/workspace/rspack/${"a".repeat(256)}`), "$");
});

test("job parsers accept base64 wire input and reject in-process binary arrays", () => {
  const input = { base64: "AP8=" };
  const job = parsed(contract.parseJob({ ...guestJob, input }));
  assert.deepEqual(job.input, input);
  rejects(contract.parseJob({ ...guestJob, input: new Uint8Array([0, 255]) }), "$.input");
});
