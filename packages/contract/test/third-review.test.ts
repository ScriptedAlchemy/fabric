import assert from "node:assert/strict";
import test from "node:test";
import * as contract from "../src/index.ts";
import type { ProviderView } from "../src/index.ts";
import { guestJob, offer, processJob, providerCapabilities } from "./fixtures.ts";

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
  return { state, id, name: "other", lastSeen: 1, why: "Disconnected", workspaces } as ProviderView;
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
