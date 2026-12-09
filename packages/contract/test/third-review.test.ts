import assert from "node:assert/strict";
import test from "node:test";
import * as contract from "../src/index.ts";
import type { ParseResult, ProviderView } from "../src/index.ts";
import { artifactManifest, capabilityDescriptor, doneOutcome, guestJob, guestReceipt, offer, processJob, providerCapabilities } from "./fixtures.ts";

function parsed<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }): T {
  assert.equal(result.ok, true);
  return result.value;
}

const capabilities = parsed(contract.parseProviderCapabilities(providerCapabilities));
const provider = capabilities.id;
const otherProvider = parsed(contract.parseProviderId(`SHA256:${"d".repeat(64)}`));
const ready: ProviderView = {
  state: "ready",
  capabilities,
  offer: parsed(contract.parseOffer(offer)),
  seenVia: "lan",
};
const codeUntrusted: ProviderView = {
  state: "code-untrusted",
  capabilities,
  publisher: capabilities.release.publisher,
};
const incompatible: ProviderView = {
  state: "incompatible",
  capabilities,
  capability: "fabric.run",
  reason: { kind: "incompatible-contract", older: "ours", ours: [1], theirs: [2] },
};

function otherView(state: "ready" | "unreachable", workspaces: readonly string[]): ProviderView {
  const id = otherProvider;
  if (state === "ready") {
    return {
      state,
      capabilities: parsed(contract.parseProviderCapabilities({ ...providerCapabilities, id, workspaces })),
      offer: parsed(contract.parseOffer({ ...offer, provider: id })),
      seenVia: "lan",
    };
  }
  return {
    state,
    id,
    name: "other",
    lastSeen: 1,
    why: "Disconnected",
    workspaces: workspaces.map((name) => parsed(contract.parseWorkspaceName(name))),
  };
}


// These bounds are on the work a parser does. A wall clock also counts the time other processes held the CPU:
// on 2026-12-08 a near-limit parse took 1,135.7 ms of wall time against its 1,000 ms bound at a load average over 120.
function cpuMs() {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
}

test("third review 1: placement authority belongs to the issued object, not its shape", () => {
  const guest = parsed(contract.placeJob(parsed(contract.parseJob(guestJob)), provider));
  const process = parsed(contract.placeJob(
    parsed(contract.parseJob(processJob)),
    provider,
    contract.workspaceOwners([ready]),
  ));
  if (guest.isolation !== "guest" || process.isolation !== "process") assert.fail("Unexpected fixture isolation.");

  const copies = [
    { ...guest },
    { ...guest, provider: otherProvider, where: { ...guest.where, id: otherProvider } },
    { ...process, provider: otherProvider },
    { ...process, where: { ...process.where, cwd: parsed(contract.parseWorkspacePath("/workspace/rspack/elsewhere")) } },
  ];
  assert.equal(contract.assertPlacedFor(guest, provider).ok, true);
  assert.equal(contract.assertPlacedFor(process, provider).ok, true);
  for (const copy of copies) {
    const dispatch = copy.provider;
    assert.equal(Reflect.apply(contract.assertPlacedFor, undefined, [copy, dispatch]).ok, false);
  }

  Reflect.set(guest, "provider", otherProvider);
  assert.equal(contract.assertPlacedFor(guest, provider).ok, false);
  Reflect.set(guest, "provider", provider);
  Reflect.set(guest, "where", { kind: "any" });
  assert.equal(contract.assertPlacedFor(guest, provider).ok, false);
});

test("third review 2: only resolved ownership evidence can authorize a process job", () => {
  const job = parsed(contract.parseJob(processJob));
  const handBuilt = new Map([["rspack", { ok: true, owner: otherProvider }]]);
  const result = Reflect.apply(contract.placeJob, undefined, [job, otherProvider, handBuilt]);
  assert.equal(result.ok, false);

  const issued = contract.workspaceOwners([ready]);
  assert.equal(contract.placeJob(job, provider, issued).ok, true);
  assert.equal(Reflect.apply(contract.placeJob, undefined, [job, provider, new Map(issued)]).ok, false);
});

test("third review 2: a sole claimant must be ready for fabric.run", () => {
  const job = parsed(contract.parseJob(processJob));
  for (const view of [codeUntrusted, incompatible]) {
    const result = contract.placeJob(job, provider, contract.workspaceOwners([view]));
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(JSON.stringify(result.error), new RegExp(view.state));
      assert.match(JSON.stringify(result.error), new RegExp(provider));
    }
  }
});

test("third review 2: last-seen claims from unreachable providers still count", () => {
  const job = parsed(contract.parseJob(processJob));
  const otherReady = otherView("ready", ["rspack"]);
  const otherUnreachable = otherView("unreachable", ["rspack"]);
  assert.equal(contract.placeJob(job, provider, contract.workspaceOwners([ready, otherReady])).ok, false);
  const ambiguous = contract.placeJob(job, provider, contract.workspaceOwners([ready, otherUnreachable]));
  assert.equal(ambiguous.ok, false);
  if (!ambiguous.ok) assert.equal(ambiguous.error.kind, "ambiguous-owner");

  const unreachableOnly = contract.placeJob(job, provider, contract.workspaceOwners([otherUnreachable]));
  assert.equal(unreachableOnly.ok, false);
  if (!unreachableOnly.ok) assert.notEqual(unreachableOnly.error.kind, "no-owner");
  assert.equal(contract.placeJob(
    job,
    provider,
    contract.workspaceOwners([otherView("unreachable", [])]),
  ).ok, false);
});

test("placement authority class: every retargeted or unissued look-alike is refused", () => {
  const guest = parsed(contract.parseJob(guestJob));
  const placed = parsed(contract.placeJob(guest, provider));
  assert.equal(contract.assertPlacedFor(placed, provider).ok, true);
  const forged = Object.create(Object.getPrototypeOf(placed)) as typeof placed;
  Object.assign(forged, placed);
  assert.equal(contract.assertPlacedFor(forged, provider).ok, false);

  for (const requested of [provider, otherProvider]) {
    assert.equal(Reflect.apply(contract.assertPlacedFor, undefined, [{ ...placed }, requested]).ok, false);
  }
});

test("third review 4: duplicate JSON members are refused before overwritten content disappears", () => {
  const deep = "[".repeat(80) + "0" + "]".repeat(80);
  const text = '{"isolation":"guest","where":{"kind":"any"},"command":' + deep + ',"command":"two"}';
  assert.equal(contract.parseJobJson(text).ok, false);
  assert.equal(contract.parseJobJson('{"isolation":"guest","where":{"kind":"any"},"command":"one","\\u0063ommand":"two"}').ok, false);
  assert.equal(contract.parseJobJson(JSON.stringify({ ...guestJob, command: "one" })).ok, true);
});

test("third review 4: lossy number tokens and ill-formed JSON strings are refused", () => {
  const offerText = JSON.stringify({ ...offer, freeCores: "NUMBER" }).replace('"NUMBER"', "0.99999999999999999");
  assert.equal(contract.parseOfferJson(offerText).ok, false);
  const exactExponent = JSON.stringify({ ...offer, freeCores: "NUMBER" }).replace('"NUMBER"', "1e3");
  const acceptedExponent = contract.parseOfferJson(exactExponent);
  assert.equal(acceptedExponent.ok, true);
  if (acceptedExponent.ok) assert.equal(acceptedExponent.value.freeCores, 1000);
  const negativeZero = JSON.stringify({ ...offer, freeCores: "NUMBER" }).replace('"NUMBER"', "-0");
  const acceptedZero = contract.parseOfferJson(negativeZero);
  assert.equal(acceptedZero.ok, true);
  if (acceptedZero.ok) assert.equal(Object.is(acceptedZero.value.freeCores, -0), false);

  for (const text of ['"\\uD800"', '"\uD800"', '"\\uDC00"', '"\\uD800x"']) {
    assert.equal(contract.parseExportNameJson(text).ok, false);
  }
  assert.equal(contract.parseExportNameJson('"fixtures"').ok, true);
});

test("strict JSON decoder class: every document parser refuses duplicate and malformed text", () => {
  const documents = [
    [contract.parseJobJson, guestJob],
    [contract.parseReceiptJson, guestReceipt],
    [contract.parseJobOutcomeJson, doneOutcome],
    [contract.parseOfferJson, offer],
    [contract.parseProviderCapabilitiesJson, providerCapabilities],
    [contract.parseCapabilityDescriptorJson, capabilityDescriptor],
    [contract.parseArtifactManifestJson, artifactManifest],
  ] as const;
  for (const [parse, value] of documents) {
    const valid = JSON.stringify(value);
    const [firstKey] = Object.keys(value);
    assert.ok(firstKey);
    const duplicate = valid.replace(`"${firstKey}":`, `"${firstKey}":null,"${firstKey}":`);
    assert.equal(parse(valid).ok, true);
    assert.equal(parse(duplicate).ok, false);
    const malformed = valid.replace(`"${firstKey}"`, `"${firstKey}\\uD800"`);
    assert.equal(parse(malformed).ok, false);
  }
});

test("value parsers reject ill-formed Unicode before any path or field uses it", () => {
  assert.equal(contract.parseWorkspacePath("/workspace/rspack/\uD800").ok, false);
  assert.equal(contract.parseJob({ ...guestJob, command: "\uDC00" }).ok, false);
  assert.equal(contract.parseArtifactManifest({
    ...artifactManifest,
    files: [{ ...artifactManifest.files[0]!, path: "\uD800" }],
  }).ok, false);
});

test("third review 3: mount grants and job events have closed value and JSON parsers", () => {
  const grant = {
    export: "fixtures",
    mode: "ro",
    job: "job-123",
    exporter: provider,
    url: "https://provider.example/v1/mounts/grant-1",
    token: "opaque",
    expiresAt: 1_800_000_001_000,
  };
  for (const name of ["parseMountGrant", "parseMountGrantJson", "parseJobEvent", "parseJobEventJson"]) {
    assert.equal(typeof Reflect.get(contract, name), "function", `${name} is exported`);
  }
  const parseGrant = Reflect.get(contract, "parseMountGrant") as (value: unknown) => ParseResult<unknown>;
  const parseGrantJson = Reflect.get(contract, "parseMountGrantJson") as (text: string) => ParseResult<unknown>;
  const grantResult = parseGrant(grant);
  assert.equal(grantResult.ok, true);
  assert.equal(parseGrantJson(JSON.stringify(grant)).ok, true);
  assert.equal(parseGrant({ ...grant, extra: true }).ok, false);

  const parseEvent = Reflect.get(contract, "parseJobEvent") as (value: unknown) => ParseResult<unknown>;
  const parseEventJson = Reflect.get(contract, "parseJobEventJson") as (text: string) => ParseResult<unknown>;
  const events = [
    { type: "accepted", job: "job-123", provider },
    { type: "booted", backend: providerCapabilities.backends[0] },
    { type: "output", stream: "stdout", chunk: { base64: "AP8=" } },
    { type: "stopped" },
  ];
  for (const event of events) {
    assert.equal(parseEvent(event).ok, true);
    assert.equal(parseEventJson(JSON.stringify(event)).ok, true);
  }
  assert.equal(parseEvent({ type: "accepted", provider }).ok, false);
  assert.equal(parseEvent({ type: "output", stream: "stdout", chunk: new Uint8Array([0]) }).ok, false);
  assert.equal(parseEvent({ type: "output", stream: "stdout", chunk: { base64: "not base64" } }).ok, false);
});

test("wire parser class: every exported boundary document has a parser pair", () => {
  const parserPairs: readonly [typeName: string, valueParser: string, jsonParser: string][] = [
    ["ProviderId", "parseProviderId", "parseProviderIdJson"],
    ["PublisherId", "parsePublisherId", "parsePublisherIdJson"],
    ["Sha256", "parseSha256", "parseSha256Json"],
    ["JobId", "parseJobId", "parseJobIdJson"],
    ["WorkspaceName", "parseWorkspaceName", "parseWorkspaceNameJson"],
    ["WorkspacePath", "parseWorkspacePath", "parseWorkspacePathJson"],
    ["ExportName", "parseExportName", "parseExportNameJson"],
    ["ReleaseName", "parseReleaseName", "parseReleaseNameJson"],
    ["Job (GuestJob | ProcessJob)", "parseJob", "parseJobJson"],
    ["Receipt (GuestReceipt | ProcessReceipt)", "parseReceipt", "parseReceiptJson"],
    ["JobOutcome", "parseJobOutcome", "parseJobOutcomeJson"],
    ["Offer", "parseOffer", "parseOfferJson"],
    ["ProviderCapabilities", "parseProviderCapabilities", "parseProviderCapabilitiesJson"],
    ["CapabilityDescriptor", "parseCapabilityDescriptor", "parseCapabilityDescriptorJson"],
    ["ArtifactManifest", "parseArtifactManifest", "parseArtifactManifestJson"],
    ["MountGrant", "parseMountGrant", "parseMountGrantJson"],
    ["JobEvent", "parseJobEvent", "parseJobEventJson"],
  ];
  for (const [, valueParser, jsonParser] of parserPairs) {
    assert.equal(typeof Reflect.get(contract, valueParser), "function");
    assert.equal(typeof Reflect.get(contract, jsonParser), "function");
  }
});

test("third review 5: filesystem paths cannot alias through malformed Unicode", () => {
  const names = ["\uD800", "\uFFFD"];
  const mounts = names.map((at) => ({ export: "fixtures", at: `/work/${at}`, mode: "ro" }));
  const files = names.map((path) => ({ path, sha256: "a".repeat(64), bytes: 0 }));
  assert.equal(contract.parseJob({ ...guestJob, mounts }).ok, false);
  assert.equal(contract.parseJobJson(JSON.stringify({ ...guestJob, mounts })).ok, false);
  assert.equal(contract.parseArtifactManifest({ ...artifactManifest, files }).ok, false);
  assert.equal(contract.parseArtifactManifestJson(JSON.stringify({ ...artifactManifest, files })).ok, false);
  assert.equal(names.every((name) => contract.parseWorkspacePath(`/workspace/rspack/${name}`).ok), false);
  assert.equal(contract.parseWorkspacePath("/workspace/rspack/\uFFFD").ok, true);
});

test("third review 5: workspace segments use UTF-8 bytes and reject mount separators", () => {
  assert.equal(contract.parseWorkspacePath(`/workspace/rspack/${"é".repeat(127)}`).ok, true);
  assert.equal(contract.parseWorkspacePath(`/workspace/rspack/${"é".repeat(128)}`).ok, false);
  assert.equal(contract.parseWorkspacePath("/workspace/rspack/child,with,commas").ok, false);
  assert.equal(contract.parseWorkspacePath("/workspace/rspack/child\0NUL").ok, false);
});

test("path canonicalization class: NFC is required for mount, manifest and workspace paths", () => {
  const nfc = "é";
  const nfd = "e\u0301";
  for (const path of [nfc, nfd]) {
    assert.equal(path.normalize("NFC"), nfc);
  }
  for (const [label, input] of [
    ["mount", { ...guestJob, mounts: [{ export: "one", at: `/work/${nfd}`, mode: "ro" }] }],
    ["manifest", { ...artifactManifest, files: [{ ...artifactManifest.files[0]!, path: `dist/${nfd}` }] }],
    ["guest cwd", { ...guestJob, cwd: `/work/${nfd}` }],
  ] as const) {
    const parse = label === "manifest" ? contract.parseArtifactManifest : contract.parseJob;
    assert.equal(parse(input).ok, false, `${label} accepted non-NFC input`);
  }
  assert.equal(contract.parseWorkspacePath(`/workspace/rspack/${nfd}`).ok, false);
  assert.equal(contract.parseWorkspacePath(`/workspace/rspack/${nfc}`).ok, true);
  assert.equal(contract.parseJob({ ...guestJob, mounts: [{ export: "one", at: `/work/${nfc}`, mode: "ro" }] }).ok, true);
  assert.equal(contract.parseArtifactManifest({
    ...artifactManifest,
    files: [{ ...artifactManifest.files[0]!, path: `dist/${nfc}` }],
  }).ok, true);
});

test("path canonicalization class: every path segment is at most 255 UTF-8 bytes", () => {
  const segment = "😀".repeat(64);
  assert.equal(new TextEncoder().encode(segment).length, 256);
  for (const at of [`/work/${segment}`, `/work/${"a".repeat(256)}`]) {
    assert.equal(contract.parseJob({ ...guestJob, mounts: [{ export: "one", at, mode: "ro" }] }).ok, false);
  }
  assert.equal(contract.parseArtifactManifest({
    ...artifactManifest,
    files: [{ ...artifactManifest.files[0]!, path: `dist/${segment}` }],
  }).ok, false);
  assert.equal(contract.parseJob({
    ...guestJob,
    mounts: [{ export: "one", at: `/work//${"a".repeat(255)}/`, mode: "ro" }],
  }).ok, true);
});

test("third review 6: manifest conflicts use bounded per-segment state", () => {
  const path = Array.from({ length: 2000 }, () => "x").join("/");
  let insertions = 0;
  let storedUnits = 0;
  const setAdd = Set.prototype.add;
  const mapSet = Map.prototype.set;
  Set.prototype.add = function (value) {
    if (typeof value === "string" && /^x(?:\/x)*$/.test(value)) {
      insertions++;
      storedUnits += value.length;
    }
    return setAdd.call(this, value);
  };
  Map.prototype.set = function (key, value) {
    if (typeof key === "string" && /^x(?:\/x)*$/.test(key)) {
      insertions++;
      storedUnits += key.length;
    }
    return mapSet.call(this, key, value);
  };
  try {
    const started = cpuMs();
    const result = contract.parseArtifactManifest({
      ...artifactManifest,
      files: [{ path, sha256: "a".repeat(64), bytes: 0 }],
    });
    assert.equal(result.ok, true);
    assert.ok(cpuMs() - started < 250, "manifest validation exceeded its small CPU budget");
    assert.ok(insertions <= 2000, `stored ${insertions} path nodes`);
    assert.ok(storedUnits <= path.length, `stored ${storedUnits} cumulative path units`);
  } finally {
    Set.prototype.add = setAdd;
    Map.prototype.set = mapSet;
  }

  const file = { path: "a/b", sha256: "a".repeat(64), bytes: 0 };
  const conflicts = [
    [file, { ...file, path: "a" }],
    [{ ...file, path: "a" }, file],
    [file, file],
    [file, { ...file, path: "a/b/c" }],
  ];
  for (const files of conflicts) {
    assert.equal(contract.parseArtifactManifest({ ...artifactManifest, files }).ok, false);
  }
});

test("bounded parser work class: every JSON parser handles a frame at its byte limit", () => {
  const documents: readonly [(text: string) => ParseResult<unknown>, unknown][] = [
    [contract.parseProviderIdJson, provider],
    [contract.parsePublisherIdJson, capabilities.release.publisher],
    [contract.parseSha256Json, "a".repeat(64)],
    [contract.parseJobIdJson, "job-123"],
    [contract.parseWorkspaceNameJson, "rspack"],
    [contract.parseWorkspacePathJson, "/workspace/rspack/src"],
    [contract.parseExportNameJson, "fixtures"],
    [contract.parseReleaseNameJson, `fabric_${"a".repeat(64)}`],
    [contract.parseJobJson, guestJob],
    [contract.parseReceiptJson, guestReceipt],
    [contract.parseJobOutcomeJson, doneOutcome],
    [contract.parseOfferJson, offer],
    [contract.parseProviderCapabilitiesJson, providerCapabilities],
    [contract.parseCapabilityDescriptorJson, capabilityDescriptor],
    [contract.parseArtifactManifestJson, artifactManifest],
    [Reflect.get(contract, "parseMountGrantJson") as (text: string) => ParseResult<unknown>, {
      export: "fixtures", mode: "ro", job: "job-123", exporter: provider,
      url: "https://provider.example/grant", token: "opaque", expiresAt: 1,
    }],
    [Reflect.get(contract, "parseJobEventJson") as (text: string) => ParseResult<unknown>, { type: "stopped" }],
  ];
  for (const [parse, document] of documents) {
    const encoded = JSON.stringify(document);
    const text = encoded + " ".repeat(contract.MAX_JSON_BYTES - encoded.length);
    const started = cpuMs();
    const result = parse(text);
    const elapsed = cpuMs() - started;
    assert.equal(result.ok, true);
    assert.ok(elapsed < 1000, `near-limit parse took ${elapsed.toFixed(1)}ms of CPU for ${encoded.slice(0, 40)}`);
  }
});

test("third review 9: readLines strips only CRLF and enforces the frame cap while reading", async () => {
  async function* bytes(...chunks: readonly string[]) {
    for (const chunk of chunks) yield new TextEncoder().encode(chunk);
  }
  async function collect(body: AsyncIterable<Uint8Array>) {
    const lines: string[] = [];
    for await (const line of contract.readLines(body)) lines.push(line);
    return lines;
  }
  assert.deepEqual(await collect(bytes("final\r")), ["final\r"]);
  assert.deepEqual(await collect(bytes("first\r\nlast\r")), ["first", "last\r"]);

  const oversized = " ".repeat(contract.MAX_JSON_BYTES + 1);
  const started = cpuMs();
  await assert.rejects(collect(bytes(oversized)), /frame.*bytes/i);
  assert.ok(cpuMs() - started < 1000, "oversized line took too much CPU to refuse");
  assert.equal((await collect(bytes(" ".repeat(contract.MAX_JSON_BYTES))))[0]?.length, contract.MAX_JSON_BYTES);
});

test("third review 7: schema validation returns null-prototype dictionaries at every depth", () => {
  const schema = {
    type: "object",
    properties: {
      nested: { type: "object", properties: { value: { type: "string" } } },
      list: { type: "array", items: { type: "object" } },
    },
  } as const;
  const data = parsed(contract.validateAgainstSchema(schema, {
    nested: { value: "ok" },
    list: [{}],
  }));
  assert.equal(typeof data, "object");
  assert.equal(Object.getPrototypeOf(data), null);
  assert.equal(Reflect.get(data as object, "constructor"), undefined);
  assert.equal(Object.getPrototypeOf(Reflect.get(data as object, "nested")), null);
  const first = Reflect.get(data as object, "list")[0] as object;
  assert.equal(Object.getPrototypeOf(first), null);
  assert.equal(Reflect.get(first, "constructor"), undefined);
});

function assertPlainDictionary(value: object): void {
  assert.equal(Object.getPrototypeOf(value), null);
  for (const key of ["constructor", "toString", "valueOf", "hasOwnProperty", "absent"]) {
    assert.equal(Reflect.get(value, key), undefined);
  }
}

test("dictionary safety class: missing prototype names remain absent", () => {
  const schema = {
    type: "object",
    properties: {
      nested: { type: "object" },
      list: { type: "array", items: { type: "object" } },
    },
  } as const;
  const data = parsed(contract.validateAgainstSchema(schema, { nested: {}, list: [{}] }));
  assertPlainDictionary(data as object);
  assertPlainDictionary(Reflect.get(data as object, "nested") as object);
  assertPlainDictionary((Reflect.get(data as object, "list") as readonly object[])[0]!);

  const properties = { constructor: { type: "string" as const } };
  Object.defineProperty(properties, "__proto__", {
    value: { type: "string" },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  const ownedValue: Record<string, string> = Object.create(null);
  Object.defineProperty(ownedValue, "constructor", {
    value: "kept",
    enumerable: true,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(ownedValue, "__proto__", {
    value: "kept",
    enumerable: true,
    configurable: true,
    writable: true,
  });
  const owned = parsed(contract.validateAgainstSchema({ type: "object", properties }, ownedValue));
  assert.equal(Object.getPrototypeOf(owned), null);
  assert.equal(Reflect.get(owned as object, "constructor"), "kept");
  assert.equal(Reflect.get(owned as object, "__proto__"), "kept");

  const job = parsed(contract.parseJob({ ...guestJob, env: { PATH: "/bin" } }));
  assert.ok(job.env);
  assertPlainDictionary(job.env);
  assertPlainDictionary(parsed(contract.parseProviderCapabilities(providerCapabilities)).contracts);
  assertPlainDictionary(parsed(contract.parseArtifactManifest(artifactManifest)).capabilities);
  const input = parsed(contract.parseCapabilityDescriptor(capabilityDescriptor)).verbs[0]!.input;
  if (input.type !== "object" || input.properties === undefined) assert.fail("Expected an object schema.");
  assertPlainDictionary(input.properties);
});

test("third review 8: environment keys cannot contain '='", () => {
  for (const key of ["=", "A=B", "=B", "A="]) {
    assert.equal(contract.parseJob({ ...processJob, env: { [key]: "example" } }).ok, false, key);
  }
  const kept = parsed(contract.parseJob({ ...processJob, env: { A: "B=example" } }));
  assert.equal(kept.env?.A, "B=example");
});

test("third review 9: captureOutput preserves stream order and a leading byte-order mark", () => {
  const captured = contract.captureOutput();
  captured.append("stdout", Uint8Array.of(0xcf));
  captured.append("stdout", "x");
  captured.append("stdout", Uint8Array.of(0x80));
  captured.append("stderr", Uint8Array.of(0xef, 0xbb, 0xbf, 0x41));
  const result = captured.finish();
  assert.equal(result.stdout, "\uFFFDx\uFFFD");
  assert.equal(result.stderr, "\uFEFFA");
  assert.equal(result.truncated.stderr, false);
  assert.equal(result.truncated.stdout, false);
});

test("third review 10: a job constructor refuses bytes the parser cannot accept", () => {
  const over = contract.guestJob({
    isolation: "guest",
    where: { kind: "any" },
    command: "echo",
    input: new Uint8Array(49_153),
  });
  assert.equal(over.ok, false);
  if (!over.ok) assert.equal(over.error.path, "$.input.base64");
});

function assertJobRoundTrip(result: { readonly ok: boolean; readonly value?: unknown }): void {
  assert.equal(typeof result.ok, "boolean");
  if (!result.ok) return;
  assert.deepEqual(contract.parseJobJson(JSON.stringify(result.value)), { ok: true, value: result.value });
}

test("constructor acceptance class: successful constructor output parses back to an equal job", () => {
  const commands = ["echo", "a".repeat(65_536), "a".repeat(65_537)];
  const inputs: Array<string | Uint8Array | undefined> = [
    undefined,
    "",
    "payload",
    "z".repeat(65_536),
    "z".repeat(65_537),
    new Uint8Array(0),
    new Uint8Array([0, 255]),
    new Uint8Array(49_152),
    new Uint8Array(49_153),
  ];
  let accepted = 0;
  for (const command of commands) {
    for (const input of inputs) {
      const guest = contract.guestJob({
        isolation: "guest",
        where: { kind: "any" },
        command,
        args: input instanceof Uint8Array ? ["--bytes", String(input.byteLength)] : ["--text"],
        ...(input === undefined ? {} : { input }),
      });
      assertJobRoundTrip(guest);
      if (guest.ok) accepted += 1;
    }
  }

  const processBase = parsed(contract.parseJob(processJob));
  if (processBase.isolation !== "process") assert.fail("Expected a process fixture.");
  for (const input of inputs) {
    const process = contract.processJob({
      ...processBase,
      command: input instanceof Uint8Array ? "cargo" : "echo",
      ...(input === undefined ? {} : { input }),
    });
    assertJobRoundTrip(process);
    if (process.ok) accepted += 1;
  }

  const digest = parsed(contract.parseSha256(`${"ab".repeat(32)}`));
  const release = contract.releaseNameFor(digest);
  assert.deepEqual(contract.parseReleaseNameJson(JSON.stringify(release)), { ok: true, value: release });
  assert.equal(contract.guestJob({
    isolation: "guest",
    where: { kind: "any" },
    command: "echo",
    input: new Uint8Array(49_153),
  }).ok, false);
  assert.equal(contract.guestJob({
    isolation: "guest",
    where: { kind: "any" },
    command: "echo",
    input: new Uint8Array(49_152),
  }).ok, true);
  assert.equal(contract.processJob({
    ...processBase,
    input: new Uint8Array(49_153),
  }).ok, false);
  assert.ok(accepted > 10, `expected many accepted jobs, got ${accepted}`);
});
