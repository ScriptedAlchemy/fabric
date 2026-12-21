import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { Proofs } from "../src/derive.ts";
import type { JobRun, PhaseRun } from "../src/types.ts";

const workA = "a".repeat(64);
const workB = "b".repeat(64);
const imageC = "c".repeat(64);
const imageD = "d".repeat(64);

const job = (provider: string, backend: string, imageSha256: string): JobRun => ({
  provider, backend, ms: 1,
  receipt: { backend, imageSha256, exitCode: 0 },
});
const phase = (work: string, sha256: string | undefined, jobs: readonly JobRun[]): PhaseRun => ({
  work, ms: 1, jobs, ...(sha256 === undefined ? {} : { sha256 }),
});

test("Proofs rejects image conflicts before work conflicts, keeps earlier images and leaves work unchanged", () => {
  const proofs = new Proofs();
  assert.equal(proofs.check(phase("w", workA, [job("p", "wasm", imageC)]), "first"), undefined);

  const error = proofs.check(phase("w", workB, [
    job("q", "nvm", imageD),
    job("p", "wasm", imageD),
  ]), "second");
  assert.match(error ?? "", /^second: p\/wasm image changed from /);
  assert.doesNotMatch(error ?? "", /disagree/);

  // The first job's new image was recorded before the second job conflicted.
  assert.match(proofs.check(phase("other", undefined, [job("q", "nvm", imageC)]), "third") ?? "",
    /^third: q\/nvm image changed from /);

  // The conflicting phase never reached the work-digest update.
  assert.equal(proofs.check(phase("w", workA, []), "fourth"), undefined);
  assert.match(proofs.check(phase("w", workB, []), "fifth") ?? "",
    /^fifth and first disagree on w/);
});

test("Proofs records images before detecting a later work-digest conflict", () => {
  const proofs = new Proofs();
  assert.equal(proofs.check(phase("w", workA, []), "base"), undefined);
  assert.match(proofs.check(phase("w", workB, [job("q", "nvm", imageD)]), "conflict") ?? "",
    /^conflict and base disagree on w/);
  assert.match(proofs.check(phase("other", undefined, [job("q", "nvm", imageC)]), "probe") ?? "",
    /^probe: q\/nvm image changed from /);
});
