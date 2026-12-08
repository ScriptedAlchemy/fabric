import assert from "node:assert/strict";
import test from "node:test";
import {
  parseCapabilityDescriptor,
  parseJob,
  parseJobOutcome,
  parseOffer,
  parseProviderCapabilities,
  parseReceipt,
} from "../src/index.ts";
import type { ParseResult } from "../src/index.ts";
import { decodeJsonText } from "../src/validation.ts";
import {
  capabilityDescriptor,
  doneOutcome,
  guestJob,
  guestReceipt,
  offer,
  processJob,
  processReceipt,
  providerCapabilities,
} from "./fixtures.ts";

function errorAt(result: ParseResult<unknown>, path: string) {
  if (result.ok) assert.fail("Expected parsing to fail.");
  assert.equal(result.error.kind, "parse-error");
  assert.equal(result.error.path, path);
  return result.error;
}

function copy<T>(value: T): T {
  return structuredClone(value);
}

function decoded(text: string): unknown {
  const result = decodeJsonText(text);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

test("parseJob accepts complete guest and process jobs", () => {
  const guest = parseJob(guestJob);
  assert.equal(guest.ok, true);
  if (guest.ok) {
    assert.equal(guest.value.isolation, "guest");
    assert.equal(guest.value.mounts?.[0]?.mode, "ro");
  }
  const process = parseJob(processJob);
  assert.equal(process.ok, true);
  if (process.ok && process.value.isolation === "process") {
    assert.equal(process.value.where.cwd, "/workspace/rspack");
  }
});

test("parseJob rejects multi-machine and mixed-isolation fields", () => {
  const cases: [unknown, string][] = [
    [{ ...guestJob, hosts: ["one", "two"] }, "$.hosts"],
    [{ ...guestJob, where: [{ kind: "here" }, { kind: "any" }] }, "$.where"],
    [{ ...guestJob, where: { kind: "workspace", cwd: "/workspace/rspack" } }, "$.where.kind"],
    [{ ...processJob, where: { kind: "here" } }, "$.where.kind"],
    [{ ...processJob, mounts: [] }, "$.mounts"],
    [{ ...processJob, user: "root" }, "$.user"],
    [{ ...guestJob, backend: "process" }, "$.backend"],
    [{ ...guestJob, signal: null }, "$.signal"],
  ];
  for (const [input, path] of cases) errorAt(parseJob(input), path);
});

test("parseJob rejects malformed common fields at the first path", () => {
  errorAt(parseJob({ ...guestJob, command: 7, cpus: 0 }), "$.command");
  errorAt(parseJob({ ...guestJob, args: ["ok", 7] }), "$.args[1]");
  errorAt(parseJob({ ...guestJob, env: { DEBUG: true } }), "$.env.DEBUG");
  errorAt(parseJob({ ...guestJob, cpus: 0 }), "$.cpus");
  errorAt(parseJob({ ...guestJob, mounts: [{ export: "fixtures", at: "../work", mode: "ro" }] }), "$.mounts[0].at");
});

test("parseProviderCapabilities accepts schema 1 and all contract versions", () => {
  const result = parseProviderCapabilities(providerCapabilities);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.value.schema, 1);
    assert.deepEqual(result.value.contracts["fabric.run"], [1, 2]);
    assert.equal(result.value.unavailable[0]?.fix, "Run fabric image build.");
  }
});

test("parseProviderCapabilities rejects contradictory and mismatched data", () => {
  const wrongRelease = copy(providerCapabilities);
  wrongRelease.release.artifactManifest = "f".repeat(64);
  errorAt(parseProviderCapabilities(wrongRelease), "$.release.name");

  const wrongCost = copy(providerCapabilities);
  wrongCost.backends[0]!.cost = "fast";
  errorAt(parseProviderCapabilities(wrongCost), "$.backends[0].cost");

  const duplicateAvailability = {
    ...copy(providerCapabilities),
    unavailable: [...providerCapabilities.unavailable, { kind: "wasm", why: "Not usable." }],
  };
  errorAt(parseProviderCapabilities(duplicateAvailability), "$.unavailable[1].kind");

  const emptyVersions = copy(providerCapabilities);
  emptyVersions.contracts["fabric.run"] = [];
  errorAt(parseProviderCapabilities(emptyVersions), "$.contracts.fabric.run");

  const fraction = copy(providerCapabilities);
  fraction.limits.cores = 1.5;
  errorAt(parseProviderCapabilities(fraction), "$.limits.cores");
});

test("parsers keep __proto__ keys as data instead of changing prototypes", () => {
  const env = decodeJsonText('{"__proto__":"safe"}');
  assert.equal(env.ok, true);
  if (!env.ok) return;
  const job = parseJob({ ...guestJob, env: env.value });
  assert.equal(job.ok, true);
  if (job.ok) {
    assert.equal(Object.hasOwn(job.value.env ?? {}, "__proto__"), true);
    assert.equal(Object.getPrototypeOf(job.value.env), null);
  }
  const capabilities = parseProviderCapabilities({
    ...providerCapabilities,
    contracts: decoded('{"__proto__":[1]}'),
  });
  assert.equal(capabilities.ok, true);
  if (capabilities.ok) {
    assert.deepEqual(capabilities.value.contracts.__proto__, [1]);
    assert.equal(Object.hasOwn(capabilities.value.contracts, "__proto__"), true);
  }
});

test("parseOffer requires live headroom and the declared guest budget", () => {
  assert.deepEqual(parseOffer(offer), { ok: true, value: offer });
  const live = { ...offer, freeMemoryMiB: 256, freeGuestBudgetMiB: 4096 };
  assert.deepEqual(parseOffer(live), { ok: true, value: live });
  const { freeGuestBudgetMiB: _, ...withoutBudget } = offer;
  errorAt(parseOffer(withoutBudget), "$.freeGuestBudgetMiB");
  errorAt(parseOffer({ ...live, freeGuestBudgetMiB: null }), "$.freeGuestBudgetMiB");
  errorAt(parseOffer({ ...live, freeGuestBudgetMiB: 255 }), "$.freeGuestBudgetMiB");
  errorAt(parseOffer({ ...offer, freeMemoryMiB: -1 }), "$.freeMemoryMiB");
  errorAt(parseOffer({ provider: offer.provider, freeCores: 1, freeSlots: 1, at: 1 }), "$.freeMemoryMiB");
});

test("parseCapabilityDescriptor preserves schema data and versions", () => {
  const result = parseCapabilityDescriptor(capabilityDescriptor);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(result.value.contracts, [1, 3, 4]);
    const input = result.value.verbs[0]?.input;
    assert.equal(input?.type, "object");
    if (input?.type === "object") assert.deepEqual(input.required, ["name"]);
  }
});

test("parseCapabilityDescriptor rejects non-data and duplicate verbs", () => {
  const badSchema = copy(capabilityDescriptor);
  (badSchema.verbs[0]!.input as Record<string, unknown>).validate = () => true;
  errorAt(parseCapabilityDescriptor(badSchema), "$.verbs[0].input.validate");

  const duplicate = copy(capabilityDescriptor);
  duplicate.verbs.push(copy(duplicate.verbs[0]!));
  errorAt(parseCapabilityDescriptor(duplicate), "$.verbs[1].name");

  const duplicateVersion = copy(capabilityDescriptor);
  duplicateVersion.contracts = [1, 1];
  errorAt(parseCapabilityDescriptor(duplicateVersion), "$.contracts[1]");
});

test("parseReceipt separates guest and process observations", () => {
  assert.deepEqual(parseReceipt(guestReceipt), { ok: true, value: guestReceipt });
  const started = { ...guestReceipt, timings: { ...guestReceipt.timings, startupMs: 42.5 } };
  assert.deepEqual(parseReceipt(started), { ok: true, value: started });
  errorAt(parseReceipt({ ...started, timings: { ...started.timings, startupMs: -1 } }), "$.timings.startupMs");
  assert.deepEqual(parseReceipt(processReceipt), { ok: true, value: processReceipt });

  const processWithGuestFields = { ...processReceipt, placement: guestReceipt.placement };
  errorAt(parseReceipt(processWithGuestFields), "$.placement");

  const processWithWasm = copy(processReceipt);
  (processWithWasm as { backend: unknown }).backend = guestReceipt.backend;
  errorAt(parseReceipt(processWithWasm), "$.backend.kind");

  const guestWithoutDigest = copy(guestReceipt);
  guestWithoutDigest.backend.wasmKernel = "sha256:unknown";
  errorAt(parseReceipt(guestWithoutDigest), "$.backend.wasmKernel");

  const fellBack = { ...guestReceipt, fallback: { from: "native-vm", why: "No image is installed." } };
  assert.deepEqual(parseReceipt(fellBack), { ok: true, value: fellBack });
  errorAt(parseReceipt({ ...fellBack, fallback: { ...fellBack.fallback, fix: "build" } }), "$.fallback.fix");
  errorAt(parseReceipt({ ...fellBack, fallback: { from: "wasm", why: "x" } }), "$.fallback.from");
  errorAt(parseReceipt({ ...fellBack, fallback: { from: "native-vm", why: "" } }), "$.fallback.why");
  errorAt(parseReceipt({ ...processReceipt, fallback: fellBack.fallback }), "$.fallback");
  const nativeBackend = { kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: guestReceipt.backend.wasmKernel };
  errorAt(parseReceipt({ ...fellBack, backend: nativeBackend }), "$.fallback");

  const rooted = { ...guestReceipt, backend: nativeBackend, root: { sha256: guestReceipt.backend.wasmKernel, cache: "hit" } };
  assert.deepEqual(parseReceipt(rooted), { ok: true, value: rooted });
  const built = { ...rooted, root: { ...rooted.root, cache: "miss", buildMs: 1250 } };
  assert.deepEqual(parseReceipt(built), { ok: true, value: built });
  errorAt(parseReceipt({ ...rooted, root: { ...rooted.root, buildMs: 1250 } }), "$.root.buildMs");
  errorAt(parseReceipt({ ...built, root: { sha256: rooted.root.sha256, cache: "miss" } }), "$.root.buildMs");
  errorAt(parseReceipt({ ...rooted, root: { ...rooted.root, cache: "stale" } }), "$.root.cache");
  errorAt(parseReceipt({ ...rooted, root: { sha256: "9c1f", cache: "hit" } }), "$.root.sha256");
  errorAt(parseReceipt({ ...guestReceipt, root: rooted.root }), "$.root");
  errorAt(parseReceipt({ ...processReceipt, root: rooted.root }), "$.root");
});

test("parseJobOutcome handles every terminal state", () => {
  assert.deepEqual(parseJobOutcome(doneOutcome), { ok: true, value: doneOutcome });
  const killed = parseJobOutcome({ status: "killed", signal: "SIGTERM", stdout: "", stderr: "", truncated: { stdout: false, stderr: false }, receipt: guestReceipt });
  assert.equal(killed.ok, true);
  const refused = parseJobOutcome({
    status: "refused",
    reason: { kind: "no-owner", cwd: "/tmp", workspaces: ["/workspace/rspack"] },
  });
  assert.equal(refused.ok, true);
  const lost = parseJobOutcome({ status: "lost", provider: offer.provider, reason: "Connection lost after acceptance." });
  assert.equal(lost.ok, true);
  const unknown = parseJobOutcome({ status: "unknown", reason: "Acceptance response was not received." });
  assert.equal(unknown.ok, true);
});

test("parseJobOutcome rejects exit/signal combinations and malformed receipts", () => {
  errorAt(parseJobOutcome({ ...doneOutcome, signal: "SIGTERM" }), "$.signal");
  errorAt(
    parseJobOutcome({ status: "killed", signal: "SIGTERM", exitCode: 1, stdout: "", stderr: "", truncated: { stdout: false, stderr: false }, receipt: guestReceipt }),
    "$.exitCode",
  );
  errorAt(parseJobOutcome({ ...doneOutcome, receipt: { ...guestReceipt, backend: { ...guestReceipt.backend, cost: "cheap" } } }), "$.receipt.backend.cost");
  errorAt(parseJobOutcome({ status: "unknown", provider: "unknown", reason: "Disconnected." }), "$.provider");
});

test("all boundary parsers return errors instead of throwing for malformed input", () => {
  const parsers = [
    parseJob,
    parseProviderCapabilities,
    parseOffer,
    parseCapabilityDescriptor,
    parseJobOutcome,
    parseReceipt,
  ];
  const malformed = [undefined, null, 42, "bad", [], new Date(), { unexpected: true }];
  for (const parse of parsers) {
    for (const input of malformed) {
      const result = parse(input);
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(typeof result.error.path, "string");
    }
  }
});
