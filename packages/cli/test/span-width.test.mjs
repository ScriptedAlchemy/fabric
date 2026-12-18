import assert from "node:assert/strict";
import test from "node:test";
import { spanWidth } from "../src/span-width.ts";

function jobReceipt() {
  return {
    program: "pnpm", placement: "same, same, same", reason: "Explicit Span", workload: "suite",
    mode: "span", state: "succeeded", exitCode: 0, id: "job", started: 1797571713163, finished: 1797571729755,
    receipt: {
      kind: "span", exit: { status: 0 },
      members: [3, 2, 2].map((processes, index) => ({
        provider: { id: "SHA256:" + String(index).repeat(64), name: "same" }, member: "same", processes,
        onlineCpus: 18, timings: { admissionMs: 269.56, bootedMs: 583.92, agentDeliveryMs: 493.35,
          guest: { queuedMs: 0, bootMs: 240.66, execMs: 10031.84, stopMs: 25.63 } },
      })),
    },
    remoteProcesses: 4,
    distribution: { providers: 3, usedProviders: 3, originProcesses: 3, remoteProcesses: 4,
      successfulRemoteProcesses: 4, onlineCpus: 54 },
  };
}

test("a three-member job receipt identifies width even when provider names collide", () => {
  assert.equal(spanWidth(jobReceipt()), 3);
});

test("an idle admitted member still counts when another member completes remote work", () => {
  const job = jobReceipt();
  job.receipt.members[2].processes = 0;
  job.remoteProcesses = 2;
  Object.assign(job.distribution, { usedProviders: 2, remoteProcesses: 2, successfulRemoteProcesses: 1 });
  assert.equal(spanWidth(job), 3);
  job.distribution.successfulRemoteProcesses = 0;
  assert.equal(spanWidth(job), undefined);
});

test("legacy, non-Span and unfinished or unsuccessful jobs have no verified width", () => {
  for (const change of [
    { receipt: undefined }, { distribution: undefined }, { mode: "local" }, { state: "lost" },
    { state: "cancelled" }, { exitCode: 1 }, { finished: undefined }, { finished: Infinity },
  ]) assert.equal(spanWidth({ ...jobReceipt(), ...change }), undefined, JSON.stringify(change));
});

test("a malformed or partial member roster has no verified width", () => {
  const sample = jobReceipt();
  const { exit, members } = sample.receipt;
  for (const receipt of [
    null,
    { kind: "guest", exit, members },
    { kind: "span", exit: { status: 0, error: "member lost" }, members },
    { kind: "span", exit: { status: 1 }, members },
    { kind: "span", exit, members: members.slice(0, 2) },
    { kind: "span", exit, members: [members[0], members[1], null] },
    { kind: "span", exit, members: [members[0], members[1], { ...members[2], warning: "guest disconnected" }] },
    { kind: "span", exit, members: [members[0], members[1], { ...members[2], timings: { admissionMs: 0 } }] },
    { kind: "span", exit, members: [members[0], members[1], { ...members[2], provider: { id: "same" } }] },
    { kind: "span", exit, members: [members[0], members[1], { ...members[2], provider: { ...members[1].provider, name: "alias" } }] },
  ]) assert.equal(spanWidth({ ...sample, receipt }), undefined, JSON.stringify(receipt));
});

test("the distribution must account for origin and remote work in the member receipts", () => {
  const job = jobReceipt();
  for (const change of [
    { usedProviders: 2 }, { originProcesses: 2, remoteProcesses: 5 },
    { successfulRemoteProcesses: 5 }, { successfulRemoteProcesses: 1.5 }, { remoteProcesses: "4" },
    { remoteProcesses: 3, successfulRemoteProcesses: 3 },
  ]) {
    const distribution = { ...job.distribution, ...change };
    assert.equal(spanWidth({ ...job, remoteProcesses: distribution.remoteProcesses, distribution }), undefined, JSON.stringify(change));
  }
  assert.equal(spanWidth({ ...job, remoteProcesses: 5 }), undefined);
});
