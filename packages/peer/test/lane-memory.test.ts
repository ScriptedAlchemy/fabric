import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { LaneMemory } from "../src/lane-memory.ts";
import type { LaneReservation } from "../src/lane-memory.ts";

// What the peer engine registers for its two lanes, 34.25 MiB.
const laneBytes = 32 * (1024 * 1024 + 4096) + 32 * (64 * 1024 + 4096);
const MiB = 1024 * 1024;

function host(availableMiB: number | undefined, at = 0) {
  const state = { availableMiB, at };
  return { state, sample: () => ({ at: state.at, availableMiB: state.availableMiB }) };
}

function admitted(result: LaneReservation | string) {
  assert.equal(typeof result, "object", String(result));
  return result as LaneReservation;
}

test("a 16 GiB host with its default 1 GiB floor admits a lane", () => {
  // The engine's former fixed 20 GiB floor refused every lane on this host.
  const lanes = new LaneMemory({ floorMiB: 1024, ...host(12_000) });
  assert.equal(admitted(lanes.admit(laneBytes)).bytes, laneBytes);
});

test("a large host whose guests left less than floor and lane refuses and says why", () => {
  // 121 GiB has a default floor of 6196 MiB. Guests left 6200 MiB available.
  const lanes = new LaneMemory({ floorMiB: 6196, ...host(6200) });
  assert.equal(lanes.admit(laneBytes),
    "the lane needs 35 MiB beyond a 6196 MiB floor and 0 MiB held for lanes being set up; 6200 MiB of host memory is available");
  const unknown = new LaneMemory({ floorMiB: 0, ...host(undefined) });
  assert.match(String(unknown.admit(laneBytes)), /available host memory is unknown$/);
});

test("an explicit floor sets the reserve and the lane still needs its own bytes", () => {
  assert.equal(typeof new LaneMemory({ floorMiB: 4096, ...host(6200) }).admit(laneBytes), "object");
  assert.equal(typeof new LaneMemory({ floorMiB: 16_384, ...host(12_000) }).admit(laneBytes), "string");
  assert.equal(typeof new LaneMemory({ floorMiB: 0, ...host(34) }).admit(laneBytes), "string");
  assert.equal(typeof new LaneMemory({ floorMiB: 0, ...host(35) }).admit(laneBytes), "object");
  for (const floorMiB of [-1, 1.5, NaN]) assert.throws(() => new LaneMemory({ floorMiB, ...host(1) }), RangeError);
});

test("lanes set up at once count each other until a later sample includes their registration", t => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const memory = host(1024 + 100, now);
  const lanes = new LaneMemory({ floorMiB: 1024, sample: memory.sample });
  const first = admitted(lanes.admit(laneBytes));
  const second = admitted(lanes.admit(laneBytes));
  assert.equal(lanes.admit(laneBytes),
    "the lane needs 35 MiB beyond a 1024 MiB floor and 69 MiB held for lanes being set up; 1124 MiB of host memory is available");

  now += 10;
  first.registered();
  // A sample read before the registration does not include it yet.
  assert.equal(typeof lanes.admit(laneBytes), "string");
  // A later sample does, so the registered lane stops counting twice.
  memory.state = { at: now + 1, availableMiB: Math.floor(1124 - laneBytes / MiB) };
  const third = lanes.admit(laneBytes);
  assert.equal(typeof third, "string", "two lanes registered or pending leave 31 MiB");
  second.release();
  admitted(lanes.admit(laneBytes));
});
