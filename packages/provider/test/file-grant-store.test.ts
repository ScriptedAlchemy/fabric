import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { FileGrantStore } from "../src/file-grant-store.ts";

test("file grant issuance visits only the expiry heap path", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const grants = new FileGrantStore<{ readonly expiresAt: number }>();
  t.after(() => grants.clear());
  let reads = 0;
  const count = 4096;
  for (let index = 0; index < count; index++) {
    // Descending deadlines take the longest insertion path, unlike monotonic issuance.
    const deadline = 20_000 - index;
    grants.set(String(index), { get expiresAt() { reads++; return deadline; } });
  }
  assert.equal(grants.size, count);
  assert.ok(reads <= count * (2 * Math.ceil(Math.log2(count)) + 1), `${reads} expiry-key reads`);
});

test("file grants expire in deadline order without another issuance", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const grants = new FileGrantStore<{ readonly expiresAt: number }>();
  t.after(() => grants.clear());
  const first = { expiresAt: 1100 }, second = { expiresAt: 1200 }, third = { expiresAt: 1300 };
  grants.set("third", third);
  grants.set("first", first);
  grants.set("second", second);
  assert.equal(grants.get("first"), first);
  assert.equal(grants.get("first"), first, "reading a grant does not consume it");
  t.mock.timers.tick(100);
  assert.equal(grants.get("first"), undefined);
  assert.equal(grants.get("second"), second);
  t.mock.timers.tick(100);
  assert.equal(grants.get("second"), undefined);
  assert.equal(grants.get("third"), third);
  t.mock.timers.tick(100);
  assert.equal(grants.size, 0);
});

test("grant deletion and replacement retire their old expiry entries", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const grants = new FileGrantStore<{ readonly expiresAt: number }>();
  t.after(() => grants.clear());
  for (let index = 0; index < 16; index++) grants.set(String(index), { expiresAt: 1100 + index });
  for (const key of ["7", "0", "15", "3"]) assert.equal(grants.delete(key), true);
  assert.equal(grants.delete("0"), false);
  const replacement = { expiresAt: 1300 };
  grants.set("1", replacement);
  t.mock.timers.tick(116);
  assert.deepEqual([...grants], [["1", replacement]]);
  t.mock.timers.tick(184);
  assert.equal(grants.size, 0);
});

test("grant cleanup yields between expiry batches and clear cancels pending cleanup", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const grants = new FileGrantStore<{ readonly expiresAt: number }>();
  t.after(() => grants.clear());
  for (let index = 0; index < 600; index++) grants.set(String(index), { expiresAt: 1100 });
  t.mock.timers.tick(100);
  assert.equal(grants.size, 344);
  t.mock.timers.tick(1);
  assert.equal(grants.size, 88);
  grants.clear();
  const next = { expiresAt: 1400 };
  grants.set("next", next);
  t.mock.timers.tick(1);
  assert.equal(grants.get("next"), next);
  t.mock.timers.tick(298);
  assert.equal(grants.size, 0);
});

test("a clock moved backwards does not expire grants early", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const grants = new FileGrantStore<{ readonly expiresAt: number }>();
  t.after(() => grants.clear());
  const grant = { expiresAt: 1100 };
  grants.set("grant", grant);
  t.mock.timers.setTime(900);
  t.mock.timers.tick(100);
  assert.equal(grants.get("grant"), grant);
  t.mock.timers.tick(100);
  assert.equal(grants.size, 0);
});
