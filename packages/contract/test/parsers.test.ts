import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  guestArchitecture,
  guestPlatform,
  parseCapabilityDescriptor,
  parseGuestPlatform,
  parseJob,
  parseJobInputs,
  parseJobOutcome,
  parseMountGrant,
  parseOffer,
  parseProviderCapabilities,
  parseReceipt,
} from "../src/index.ts";
import type { ParseResult } from "../src/index.ts";
import { membershipWire } from "../src/membership.ts";
import { decodeJsonText } from "../src/validation.ts";
import {
  capabilityDescriptor,
  doneOutcome,
  guestJob,
  guestReceipt,
  nativeBackend,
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

test("networking is optional on guest jobs and receipts and forbidden on process jobs and receipts", () => {
  for (const network of ["isolated", "direct"]) {
    assert.deepEqual(parseJob({ ...guestJob, network }), { ok: true, value: { ...guestJob, network } });
    assert.deepEqual(parseReceipt({ ...guestReceipt, network }), { ok: true, value: { ...guestReceipt, network } });
    errorAt(parseJob({ ...processJob, network }), "$.network");
    errorAt(parseReceipt({ ...processReceipt, network }), "$.network");
  }
  for (const network of [false, true, null, "", "bridge"]) {
    errorAt(parseJob({ ...guestJob, network }), "$.network");
    errorAt(parseReceipt({ ...guestReceipt, network }), "$.network");
  }
});

test("provider capabilities advertise direct networking only as an explicit opt-in", () => {
  const enabled = { ...providerCapabilities, directNetworking: true };
  assert.deepEqual(parseProviderCapabilities(enabled), { ok: true, value: enabled });
  for (const directNetworking of [false, null, 1, "true"]) {
    errorAt(parseProviderCapabilities({ ...providerCapabilities, directNetworking }), "$.directNetworking");
  }
});

test("parseJob rejects malformed common fields at the first path", () => {
  errorAt(parseJob({ ...guestJob, command: 7, cpus: 0 }), "$.command");
  errorAt(parseJob({ ...guestJob, args: ["ok", 7] }), "$.args[1]");
  errorAt(parseJob({ ...guestJob, env: { DEBUG: true } }), "$.env.DEBUG");
  errorAt(parseJob({ ...guestJob, cpus: 0 }), "$.cpus");
  errorAt(parseJob({ ...guestJob, mounts: [{ export: "fixtures", at: "../work", mode: "ro" }] }), "$.mounts[0].at");
});

test("parseProviderCapabilities accepts schema 1", () => {
  const result = parseProviderCapabilities(providerCapabilities);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.value.schema, 1);
    assert.equal(result.value.unavailable[0]?.fix, "Install a guest image.");
  }
});

test("a detected native backend can report a separate admission refusal", () => {
  const blocked = { ...providerCapabilities, backends: [...providerCapabilities.backends, nativeBackend],
    unavailable: [], nativeAdmissionRefusal: "Install mkfs.ext4" };
  assert.deepEqual(parseProviderCapabilities(blocked), { ok: true, value: blocked });
  for (const reason of ["", 2, null]) {
    errorAt(parseProviderCapabilities({ ...blocked, nativeAdmissionRefusal: reason }), "$.nativeAdmissionRefusal");
  }
  errorAt(parseProviderCapabilities({ ...providerCapabilities, nativeAdmissionRefusal: "no disk" }), "$.nativeAdmissionRefusal");
});

test("parseProviderCapabilities rejects contradictory and mismatched data", () => {
  const wrongRelease = structuredClone(providerCapabilities);
  wrongRelease.release.artifactManifest = "f".repeat(64);
  errorAt(parseProviderCapabilities(wrongRelease), "$.release.name");

  const wrongCost = structuredClone(providerCapabilities);
  wrongCost.backends[0]!.cost = "fast";
  errorAt(parseProviderCapabilities(wrongCost), "$.backends[0].cost");

  const duplicateAvailability = {
    ...structuredClone(providerCapabilities),
    unavailable: [...providerCapabilities.unavailable, { kind: "wasm", why: "Not usable." }],
  };
  errorAt(parseProviderCapabilities(duplicateAvailability), "$.unavailable[1].kind");

  const fraction = structuredClone(providerCapabilities);
  fraction.limits.cores = 1.5;
  errorAt(parseProviderCapabilities(fraction), "$.limits.cores");

  const { architecture: _, ...unstated } = providerCapabilities;
  errorAt(parseProviderCapabilities(unstated), "$.architecture");
  errorAt(parseProviderCapabilities({ ...providerCapabilities, architecture: "x86_64/v2" }), "$.architecture");
});

test("a provider states the digest of the machine it runs on", () => {
  const parsed = parseProviderCapabilities(providerCapabilities);
  assert.equal(parsed.ok && parsed.value.host, providerCapabilities.host);
  const { host: _, ...unstated } = providerCapabilities;
  errorAt(parseProviderCapabilities(unstated), "$.host");
  for (const host of ["", "machine-1", "C".repeat(64), "c".repeat(63)]) {
    errorAt(parseProviderCapabilities({ ...providerCapabilities, host }), "$.host");
  }
});

test("the seed's provider list names every provider, the seed included", () => {
  const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  const seed = { id: providerCapabilities.id, url: "https://192.0.2.1:7000", name: "ubuntu-main" };
  const member = { id: `SHA256:${"d".repeat(64)}`, url: "https://192.0.2.2:7000", name: "mac-lan" };
  const snapshot = { fabricName: "trio", self: seed, providers: [member] };
  assert.deepEqual(membershipWire.snapshot(encode(snapshot)), snapshot);
  const { name: _, ...unnamed } = member;
  assert.throws(() => membershipWire.snapshot(encode({ ...snapshot, providers: [unnamed] })), /Invalid membership field name/);
  assert.throws(() => membershipWire.snapshot(encode({ ...snapshot, self: { ...seed, name: undefined } })), /Invalid membership field name/);
  assert.throws(() => membershipWire.snapshot(encode({ ...snapshot, providers: [{ ...member, name: "mac lan" }] })), /Invalid membership field name/);
});

test("a guest job's architecture pins a native VM of that instruction set on a fleet provider", () => {
  const pinned = parseJob({ ...guestJob, architecture: "amd64" });
  assert.equal(pinned.ok && pinned.value.isolation === "guest" ? pinned.value.architecture : undefined, "amd64");
  errorAt(parseJob({ ...guestJob, architecture: "AMD64" }), "$.architecture");
  errorAt(parseJob({ ...guestJob, backend: "wasm", architecture: "arm64" }), "$.architecture");
  errorAt(parseJob({ ...guestJob, where: { kind: "here" }, architecture: "arm64" }), "$.architecture");
  errorAt(parseJob({ ...processJob, architecture: "arm64" }), "$.architecture");
  assert.equal(guestArchitecture("x64"), "amd64");
  assert.equal(guestArchitecture("arm64"), "arm64");
  assert.equal(guestPlatform(guestArchitecture("x64")), "linux/amd64");
  assert.deepEqual(parseGuestPlatform("linux/arm64"), { ok: true, value: "arm64" });
  assert.equal(parseGuestPlatform("linux/arm/v7").ok, false);
  assert.equal(parseGuestPlatform("windows/amd64").ok, false);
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
});

test("parseOffer requires live headroom and the declared guest budget", () => {
  assert.deepEqual(parseOffer(offer), { ok: true, value: offer });
  for (const hostCpuPercent of [0, 100]) {
    const measured = { ...offer, hostCpuPercent };
    assert.deepEqual(parseOffer(measured), { ok: true, value: measured });
  }
  errorAt(parseOffer({ ...offer, hostAvailableMiB: 1024 }), "$.hostAvailableMiB");
  for (const hostCpuPercent of [-1, 101, "30", 0.5]) errorAt(parseOffer({ ...offer, hostCpuPercent }), "$.hostCpuPercent");
  const live = { ...offer, freeMemoryMiB: 256, freeGuestBudgetMiB: 4096 };
  assert.deepEqual(parseOffer(live), { ok: true, value: live });
  const { freeGuestBudgetMiB: _, ...withoutBudget } = offer;
  errorAt(parseOffer(withoutBudget), "$.freeGuestBudgetMiB");
  errorAt(parseOffer({ ...live, freeGuestBudgetMiB: null }), "$.freeGuestBudgetMiB");
  errorAt(parseOffer({ ...live, freeGuestBudgetMiB: 255 }), "$.freeGuestBudgetMiB");
  errorAt(parseOffer({ ...offer, freeMemoryMiB: -1 }), "$.freeMemoryMiB");
  errorAt(parseOffer({ provider: offer.provider, freeCores: 1, freeSlots: 1, at: 1 }), "$.freeMemoryMiB");
});

test("parseCapabilityDescriptor preserves schema data and its contract version", () => {
  const result = parseCapabilityDescriptor(capabilityDescriptor);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.value.contract, 3);
    const input = result.value.verbs[0]?.input;
    assert.equal(input?.type, "object");
    if (input?.type === "object") assert.deepEqual(input.required, ["name"]);
  }
});

test("parseCapabilityDescriptor rejects non-data, duplicate verbs and a contract that is not a positive integer", () => {
  const badSchema = structuredClone(capabilityDescriptor);
  (badSchema.verbs[0]!.input as Record<string, unknown>).validate = () => true;
  errorAt(parseCapabilityDescriptor(badSchema), "$.verbs[0].input.validate");

  const duplicate = structuredClone(capabilityDescriptor);
  duplicate.verbs.push(structuredClone(duplicate.verbs[0]!));
  errorAt(parseCapabilityDescriptor(duplicate), "$.verbs[1].name");

  for (const contract of [0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    errorAt(parseCapabilityDescriptor({ ...capabilityDescriptor, contract }), "$.contract");
  }
});

test("parseReceipt separates guest and process observations", () => {
  assert.deepEqual(parseReceipt(guestReceipt), { ok: true, value: guestReceipt });
  const started = { ...guestReceipt, timings: { ...guestReceipt.timings, startupMs: 42.5 } };
  assert.deepEqual(parseReceipt(started), { ok: true, value: started });
  errorAt(parseReceipt({ ...started, timings: { ...started.timings, startupMs: -1 } }), "$.timings.startupMs");
  const dropped = { ...guestReceipt, undelivered: { stdout: 5, stderr: 0 } };
  assert.deepEqual(parseReceipt(dropped), { ok: true, value: dropped });
  errorAt(parseReceipt({ ...dropped, undelivered: { stdout: -1, stderr: 0 } }), "$.undelivered.stdout");
  errorAt(parseReceipt({ ...dropped, undelivered: { stdout: 1 } }), "$.undelivered.stderr");
  assert.deepEqual(parseReceipt(processReceipt), { ok: true, value: processReceipt });

  const processWithGuestFields = { ...processReceipt, placement: guestReceipt.placement };
  errorAt(parseReceipt(processWithGuestFields), "$.placement");

  const processWithWasm = structuredClone(processReceipt);
  (processWithWasm as { backend: unknown }).backend = guestReceipt.backend;
  errorAt(parseReceipt(processWithWasm), "$.backend.kind");

  const guestWithoutDigest = structuredClone(guestReceipt);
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

  const digest = guestReceipt.backend.wasmKernel;
  const input = { name: "prompt.txt", bytes: 5 << 20, sha256: digest };
  const fed = { ...guestReceipt, inputs: [input, { name: ".env_2-b", bytes: 0, sha256: digest }] };
  assert.deepEqual(parseReceipt(fed), { ok: true, value: fed });
  assert.deepEqual(parseJobInputs(fed.inputs), { ok: true, value: fed.inputs });
  errorAt(parseReceipt({ ...guestReceipt, inputs: [] }), "$.inputs");
  errorAt(parseReceipt({ ...guestReceipt, inputs: Array.from({ length: 257 }, (_, index) => ({ ...input, name: `f${index}` })) }), "$.inputs");
  errorAt(parseReceipt({ ...guestReceipt, inputs: [input, { ...input, name: "PROMPT.TXT" }] }), "$.inputs[1].name");
  for (const name of ["", ".", "..", "a/b", "a b", "\u00e9", "x".repeat(256)]) {
    errorAt(parseReceipt({ ...guestReceipt, inputs: [{ ...input, name }] }), "$.inputs[0].name");
  }
  errorAt(parseReceipt({ ...guestReceipt, inputs: [{ ...input, bytes: -1 }] }), "$.inputs[0].bytes");
  errorAt(parseReceipt({ ...guestReceipt, inputs: [{ ...input, bytes: 1.5 }] }), "$.inputs[0].bytes");
  errorAt(parseReceipt({ ...guestReceipt, inputs: [{ ...input, sha256: "9c1f" }] }), "$.inputs[0].sha256");
  errorAt(parseReceipt({ ...guestReceipt, inputs: [{ name: input.name, bytes: input.bytes }] }), "$.inputs[0].sha256");
  errorAt(parseReceipt({ ...guestReceipt, inputs: [{ ...input, path: "/etc/passwd" }] }), "$.inputs[0].path");
  errorAt(parseReceipt({ ...processReceipt, inputs: fed.inputs }), "$.inputs");

  const image = { reference: "app:latest", identity: `sha256:${"a".repeat(64)}`, platform: "linux/arm64" };
  const imaged = { ...rooted, root: { ...rooted.root, image } };
  assert.deepEqual(parseReceipt(imaged), { ok: true, value: imaged });
  const { platform: _, ...unplatformed } = image;
  errorAt(parseReceipt({ ...rooted, root: { ...rooted.root, image: unplatformed } }), "$.root.image.platform");
  errorAt(parseReceipt({ ...rooted, root: { ...rooted.root, image: { ...image, platform: "linux/arm/v7" } } }), "$.root.image.platform");
});

test("guest receipt filesystem counts are nonnegative safe integers", () => {
  const filesystem = { readBytes: 0, writeBytes: Number.MAX_SAFE_INTEGER };
  const receipt = { ...guestReceipt, filesystem };
  assert.deepEqual(parseReceipt(receipt), { ok: true, value: receipt });
  const combined = { ...guestReceipt, network: "direct", filesystem };
  assert.deepEqual(parseReceipt(combined), { ok: true, value: combined });

  for (const bad of [
    { readBytes: -1, writeBytes: 0 },
    { readBytes: 0, writeBytes: -0.5 },
    { readBytes: 1.5, writeBytes: 0 },
    { readBytes: Number.MAX_SAFE_INTEGER + 1, writeBytes: 0 },
    { readBytes: "4", writeBytes: 0 },
    { readBytes: null, writeBytes: 0 },
  ]) {
    const path = "readBytes" in bad && typeof bad.readBytes !== "number" || bad.readBytes < 0 || !Number.isSafeInteger(bad.readBytes)
      ? "$.filesystem.readBytes" : "$.filesystem.writeBytes";
    errorAt(parseReceipt({ ...guestReceipt, filesystem: bad }), path);
  }

  errorAt(parseReceipt({ ...guestReceipt, filesystem: { readBytes: 1 } }), "$.filesystem.writeBytes");
  errorAt(parseReceipt({ ...guestReceipt, filesystem: { readBytes: 1, writeBytes: 2, extra: 3 } }), "$.filesystem.extra");
  errorAt(parseReceipt({ ...processReceipt, filesystem: { readBytes: 1, writeBytes: 2 } }), "$.filesystem");
});

test("job receipts require actual links and identify the transfer each link carried", () => {
  const { transfers: _, ...older } = guestReceipt;
  errorAt(parseReceipt(older), "$.transfers");
  const links = [{ sender: "10.0.0.2", receiver: "10.0.0.1" }];
  const transfers = [
    { kind: "job", protocol: "tls", links: [{ sender: "::1", receiver: "::1" }] },
    { kind: "mount", at: "/work", protocol: "rdma", links },
  ];
  const mounted = { ...guestReceipt, transfers };
  assert.deepEqual(parseReceipt(mounted), { ok: true, value: mounted });
  errorAt(parseReceipt({ ...processReceipt, transfers }), "$.transfers[1]");
  errorAt(parseReceipt({ ...guestReceipt, transfers: [{ kind: "job", protocol: "tls", links: [] }] }), "$.transfers[0].links");
  errorAt(parseReceipt({ ...guestReceipt, transfers: [{ kind: "job", protocol: "rdma", links }] }), "$.transfers[0]");
  errorAt(parseReceipt({ ...guestReceipt, transfers: [{ kind: "job", protocol: "tls", links: [
    { sender: "example.com", receiver: "10.0.0.1" },
  ] }] }), "$.transfers[0].links[0].sender");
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

test("snapshot identity is validated in jobs, mount grants and guest receipts", () => {
  const snapshot = "c6fb5e40-8292-4c45-8f08-e2467f71cd16";
  const mount = { export: "fixtures", at: "/work", mode: "ro", snapshot };
  const job = { ...guestJob, mounts: [mount] };
  const receipt = { ...guestReceipt, mounts: [mount] };
  assert.deepEqual(parseJob(job), { ok: true, value: job });
  assert.deepEqual(parseReceipt(receipt), { ok: true, value: receipt });
  errorAt(parseJob({ ...job, mounts: [{ ...mount, snapshot: snapshot.toUpperCase() }] }), "$.mounts[0].snapshot");
  errorAt(parseJob({ ...job, mounts: [{ ...mount, mode: "rw" }] }), "$.mounts[0].mode");
  errorAt(parseJob({ ...job, mounts: [{ ...mount, coherent: true }] }), "$.mounts[0].coherent");
  errorAt(parseReceipt({ ...receipt, mounts: [mount, mount] }), "$.mounts[1].at");
  errorAt(parseReceipt({ ...receipt, mounts: [{ ...mount, snapshot: "" }] }), "$.mounts[0].snapshot");
  const grant = {
    export: mount.export, snapshot, job: guestReceipt.job, mode: "ro",
    exporter: guestReceipt.provider.id, url: "https://127.0.0.1:7700/", token: "grant", expiresAt: 10,
  };
  assert.deepEqual(parseMountGrant(grant), { ok: true, value: grant });
  errorAt(parseMountGrant({ ...grant, mode: "rw" }), "$.mode");
  errorAt(parseMountGrant({ ...grant, snapshot: null }), "$.snapshot");
});

test("workspace change collection requires an isolated root and disjoint relative selections", () => {
  const workspaceChanges = ["src", "bin/tool"];
  const job = { isolation: "guest", where: { kind: "any" }, command: "make", cwd: "/workspace",
    root: { sha256: "a".repeat(64), archiveBytes: 512, imageBytes: 4096 },
    mounts: [{ export: "results", at: "/out", mode: "rw" }], workspaceChanges };
  const parsed = parseJob(job);
  assert.ok(parsed.ok && parsed.value.isolation === "guest");
  workspaceChanges[0] = "changed";
  assert.deepEqual(parsed.value.workspaceChanges, ["src", "bin/tool"]);
  assert.ok(parseJob({ ...job, workspaceChanges: [] }).ok);
  const edit = { path: "src/file", base64: "YQ==" };
  const changed = parseJob({ ...job, workspaceEdits: [edit] });
  assert.ok(changed.ok && changed.value.isolation === "guest");
  edit.base64 = "";
  assert.equal(changed.value.workspaceEdits?.[0]?.base64, "YQ==");
  for (const workspaceEdits of [[], [edit, edit], [{ ...edit, path: "../file" }], [{ ...edit, base64: "_" }],
    [{ ...edit, base64: "YWFh".repeat(65536) }], [{ ...edit, mode: 1 }]]) {
    assert.equal(parseJob({ ...job, workspaceEdits }).ok, false);
  }
  const { workspaceChanges: ignored, ...ordinary } = job;
  assert.equal(parseJob({ ...ordinary, workspaceEdits: [edit] }).ok, false);
  for (const invalid of [["a", "a"], ["d/x", "d"], ["."], ["../x"], ["a//b"], ["x/."], ["/root"],
    ["x\u0000"], ["a\\b"], ["\ud800"], ["e\u0301"], ["é".repeat(128)], [1]]) {
    assert.equal(parseJob({ ...job, workspaceChanges: invalid }).ok, false);
  }
  const { root: _, ...withoutRoot } = job;
  for (const invalid of [withoutRoot, { ...job, cwd: "/" }, { ...job, mounts: [] },
    { ...job, mounts: [{ export: "results", at: "/out", mode: "ro" }] }]) {
    assert.equal(parseJob(invalid).ok, false);
  }
});

test("a workspace overlay is true on a native job over one live read-only /workspace mount", () => {
  const lower = { export: "checkout", at: "/workspace", mode: "ro" } as const;
  const job = { isolation: "guest", where: { kind: "any" }, command: "npm", backend: "native-vm", cwd: "/workspace",
    mounts: [lower], workspaceOverlay: true } as const;
  const parsed = parseJob(job);
  assert.ok(parsed.ok && parsed.value.isolation === "guest" && parsed.value.workspaceOverlay === true);
  const root = { sha256: "a".repeat(64), archiveBytes: 512, imageBytes: 4096 };
  const { backend: _, ...unpinned } = job;
  const { mounts: __, ...unmounted } = job;
  assert.ok(parseJob({ ...unpinned, root }).ok);
  assert.ok(parseJob({ ...unpinned, architecture: "arm64" }).ok);
  for (const workspaceOverlay of [false, null, 1, "true", {}]) {
    errorAt(parseJob({ ...job, workspaceOverlay }), "$.workspaceOverlay");
  }
  for (const invalid of [unpinned, { ...job, backend: "wasm" }, { ...unpinned, where: { kind: "here" } }, unmounted,
    { ...job, mounts: [] }, { ...job, mounts: [{ ...lower, mode: "rw" }] }, { ...job, mounts: [{ ...lower, at: "/src" }] },
    { ...job, mounts: [{ ...lower, snapshot: "c6fb5e40-8292-4c45-8f08-e2467f71cd16" }] }, { ...job, mounts: [lower, { export: "out", at: "/out", mode: "rw" }] },
    { ...job, root, mounts: [{ export: "results", at: "/out", mode: "rw" }], workspaceChanges: ["src"] }]) {
    errorAt(parseJob(invalid), "$.workspaceOverlay");
  }
});

// Peers of different builds send each other jobs. Add a job with a new field here. Never change one that is already here.
test("a guest job keeps every field it was first sent with, and an unknown field is refused", () => {
  const root = { sha256: "a".repeat(64), archiveBytes: 512, imageBytes: 4096 };
  const mount = { export: "checkout", at: "/workspace", mode: "ro" };
  const native = { backend: "native-vm" };
  const jobs = [
    { isolation: "guest", where: { kind: "any" }, command: "npm", args: ["test"], env: { CI: "yes" }, input: "text", cpus: 2, timeoutMs: 1000,
      backend: "native-vm", network: "direct", memoryMiB: 512, cwd: "/workspace", user: "dev", mounts: [mount], root, architecture: "arm64" },
    { isolation: "guest", where: { kind: "any" }, command: "npm", cwd: "/workspace", root, mounts: [{ export: "out", at: "/out", mode: "rw" }],
      workspaceChanges: ["src"], workspaceEdits: [{ path: "src/a", base64: "YQ==" }] },
    { isolation: "guest", where: { kind: "any" }, command: "npm", root, mounts: [mount], workspaceOverlay: true },
    { isolation: "guest", where: { kind: "any" }, command: "npm", root, mounts: [mount], standing: "example/project" },
    { isolation: "guest", where: { kind: "any" }, command: "npm", ...native, machineStore: true },
  ];
  for (const job of jobs) {
    const parsed = parseJob(job);
    assert.ok(parsed.ok, JSON.stringify(parsed));
    assert.deepEqual(structuredClone(parsed.value), job);
    assert.equal(parseJob({ ...job, notYetKnown: true }).ok, false);
  }
});

test("a standing job is a rooted fleet job that only reads its mounts", () => {
  const root = { sha256: "a".repeat(64), archiveBytes: 512, imageBytes: 4096 };
  const job = { isolation: "guest", where: { kind: "any" }, command: "npm", root, standing: "project",
    mounts: [{ export: "inputs", at: "/fabric/inputs", mode: "ro" }] } as const;
  const parsed = parseJob(job);
  assert.ok(parsed.ok && parsed.value.isolation === "guest" && parsed.value.standing === "project");
  for (const standing of [false, null, 1, true, "", "x".repeat(257), {}]) errorAt(parseJob({ ...job, standing }), "$.standing");
  const { root: _, ...rootless } = job;
  for (const invalid of [rootless, { ...job, mounts: [{ export: "out", at: "/out", mode: "rw" }] },
    { ...job, mounts: [{ export: "checkout", at: "/workspace", mode: "ro" }], workspaceOverlay: true }]) {
    errorAt(parseJob(invalid), "$.standing");
  }
  errorAt(parseJob({ ...job, machineStore: true }), "$.machineStore");
});

test("only a native guest can ask for its machine's store", () => {
  const job = { isolation: "guest", where: { kind: "any" }, command: "true" } as const;
  for (const native of [{ backend: "native-vm" }, { architecture: "amd64" }, { root: { sha256: "a".repeat(64), archiveBytes: 512, imageBytes: 4096 } }]) {
    const parsed = parseJob({ ...job, ...native, machineStore: true });
    assert.ok(parsed.ok && parsed.value.isolation === "guest" && parsed.value.machineStore === true);
  }
  errorAt(parseJob({ ...job, machineStore: true }), "$.machineStore");
  errorAt(parseJob({ ...job, backend: "wasm", machineStore: true }), "$.machineStore");
  errorAt(parseJob({ ...job, backend: "native-vm", machineStore: false }), "$.machineStore");
});

test("native network refusal and missing executable markers have distinct scopes", () => {
  const direct = { ...providerCapabilities, backends: [nativeBackend], unavailable: [], directNetworking: true,
    nativeNetworkRefusal: "Direct networking unavailable" };
  assert.deepEqual(parseProviderCapabilities(direct), { ok: true, value: direct });
  errorAt(parseProviderCapabilities({ ...providerCapabilities, nativeNetworkRefusal: "Direct networking unavailable" }), "$.nativeNetworkRefusal");
  errorAt(parseProviderCapabilities({ ...direct, nativeNetworkRefusal: "" }), "$.nativeNetworkRefusal");
  const missing = { ...guestReceipt, backend: nativeBackend, commandNotFound: true };
  assert.deepEqual(parseReceipt(missing), { ok: true, value: missing });
  errorAt(parseReceipt({ ...guestReceipt, commandNotFound: true }), "$.commandNotFound");
  errorAt(parseReceipt({ ...missing, commandNotFound: false }), "$.commandNotFound");
});
