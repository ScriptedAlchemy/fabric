import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { crc32 } from "node:zlib";
import { createPlacement, encodePlacement } from "../federation/fabric/placement.mjs";
import { packMemberModels, unpackMemberModels } from "../federation/member-model.mjs";
import { openPageModel } from "../federation/page-model.mjs";

const shape = { kernel: "a".repeat(64), cpus: 4, primaryCpus: 2, memoryMiB: 128, numa: true };

function weights(prior, version = 1, ownershipOnly = false) {
  const bytes = Buffer.alloc(version === 3 ? 44 + 4 * 1307 : version === 2 ? 408 : 36);
  bytes.write("UKPM");
  [version, ownershipOnly ? 2 : version === 2 ? 3 : 1, 65536, 2048].forEach((n, i) => bytes.writeUInt32LE(n, 4 + 4 * i));
  bytes.fill(ownershipOnly ? 6 : prior, 28, 32);
  if (version >= 2) {
    bytes.writeBigUInt64LE(BigInt(prior), 32);
    bytes.writeFloatLE(0.125, 40);
  }
  bytes.writeUInt32LE(crc32(bytes.subarray(0, -4)), bytes.length - 4);
  return bytes;
}

test("a single writer atomically replaces both page models and restores only the matching machine", async t => {
  const dir = await mkdtemp(join(tmpdir(), "uk-model-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "weights");
  const first = openPageModel(path, shape);
  try {
    assert.equal(first.seed, undefined);
    first.save(weights(6), weights(7));
    assert.throws(() => openPageModel(path, shape), /locked/);
    first.save(weights(8), weights(9));
    if ((await readdir(dir)).includes("weights-journal")) assert.equal((await stat(path + "-journal")).size, 0);
    const damaged = weights(10);
    damaged[31] ^= 1;
    assert.throws(() => first.save(weights(10), damaged), /Invalid/);
    assert.throws(() => openPageModel(path, shape), /locked/);
  } finally { first.close(); }

  for (const change of [{ kernel: "b".repeat(64) }, { primaryCpus: 1 }, { memoryMiB: 256 }, { numa: false }]) {
    assert.throws(() => openPageModel(path, { ...shape, ...change }), /different kernel or machine shape/);
  }
  const second = openPageModel(path, shape);
  try {
    assert.deepEqual(second.seed, { primary: weights(8), secondary: weights(9) });
    second.save(weights(10, 2), weights(11, 2));
  } finally { second.close(); }
  const logistic = openPageModel(path, shape);
  const primary = weights(10, 2, true), secondary = weights(11, 2, true);
  try {
    assert.deepEqual(logistic.seed, { primary: weights(10, 2), secondary: weights(11, 2) });
    logistic.save(primary, secondary);
  } finally { logistic.close(); }
  const migrated = openPageModel(path, shape);
  try {
    assert.deepEqual(migrated.seed, { primary, secondary });
    migrated.save(weights(12, 3, true), weights(13, 3, true));
  } finally { migrated.close(); }
  const resource = openPageModel(path, shape);
  try { assert.deepEqual(resource.seed, { primary: weights(12, 3, true), secondary: weights(13, 3, true) }); }
  finally { resource.close(); }
  assert.deepEqual(await readdir(dir), ["weights"]);

  const db = new DatabaseSync(path);
  db.prepare("UPDATE model SET p=? WHERE id=1").run(weights(10));
  db.close();
  assert.throws(() => openPageModel(path, shape), /checksum mismatch/);
});


test("a crashed writer releases its lock and the next session recovers its last committed pair", async t => {
  const dir = await mkdtemp(join(tmpdir(), "uk-recover-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "weights");
  const source = `
    import { openPageModel } from ${JSON.stringify(new URL("../federation/page-model.mjs", import.meta.url).href)};
    const model = openPageModel(process.argv[1], JSON.parse(process.argv[2]));
    model.save(Buffer.from(process.argv[3], "hex"), Buffer.from(process.argv[4], "hex"));
    process.send("committed");
    process.on("message", () => {});
  `;
  const writer = spawn(process.execPath, ["--input-type=module", "-e", source, path, JSON.stringify(shape),
    weights(7).toString("hex"), weights(9).toString("hex")], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(writer, "exit");
  try {
    const ready = await Promise.race([once(writer, "message"), exited.then(() => { throw new Error("Writer exited early"); })]);
    assert.equal(ready[0], "committed");
    assert.throws(() => openPageModel(path, shape), /locked/);
  } finally {
    writer.kill("SIGKILL");
    await exited;
  }
  const recovered = openPageModel(path, shape);
  try { assert.deepEqual(recovered.seed, { primary: weights(7), secondary: weights(9) }); }
  finally { recovered.close(); }
});

test("a group restores all native learners from one row in physical member order", async t => {
  const dir = await mkdtemp(join(tmpdir(), "group-model-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "weights");
  const group = { ...shape, members: [{ host: "spark", first: 0, count: 1 }, { host: "mac", first: 1, count: 1 }] };
  const primary = weights(41, 2), members = [weights(42, 2), weights(43, 2)];
  const store = openPageModel(path, group);
  try { store.save(primary, packMemberModels(members)); } finally { store.close(); }
  const resumed = openPageModel(path, group);
  try {
    assert.deepEqual(resumed.seed.primary, primary);
    assert.deepEqual(unpackMemberModels(resumed.seed.secondary, 2), members);
    assert.throws(() => resumed.save(primary, packMemberModels([weights(5)])), /count/);
  } finally { resumed.close(); }
  assert.throws(() => openPageModel(path, { ...group, members: [...group.members].reverse() }), /different kernel or machine shape/);
});

test("learned placement can reuse named outcomes after a layout change without applying old page addresses", async t => {
  const dir = await mkdtemp(join(tmpdir(), "group-placement-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "weights");
  const placement = encodePlacement(createPlacement({ identities: ["spark-a", "mac"] }).state());
  const two = openPageModel(path, shape);
  try { two.save(weights(6), weights(7), placement); } finally { two.close(); }

  const group = { ...shape, cpus: 6, members: [{ host: "mac", first: 0, count: 2 }, { host: "spark-b", first: 2, count: 2 }] };
  const options = { resumePlacement: true };
  const three = openPageModel(path, group, options);
  try {
    assert.equal(three.seed, undefined);
    assert.deepEqual(three.placement, placement);
    assert.throws(() => three.save(weights(6), weights(7)), /member/i);
  } finally { three.close(); }
  const original = openPageModel(path, shape);
  try { assert.deepEqual(original.seed.primary, weights(6)); } finally { original.close(); }
  assert.throws(() => openPageModel(path, { ...group, kernel: "b".repeat(64) }, options), /different kernel/);

  const fresh = openPageModel(path, group, options);
  try { fresh.save(weights(8), packMemberModels([weights(9), weights(10)]), placement); } finally { fresh.close(); }
  const reopened = openPageModel(path, group);
  try { assert.deepEqual(reopened.seed.primary, weights(8)); } finally { reopened.close(); }
  assert.deepEqual(await readdir(dir), ["weights"]);
});

test("reserved leaf models keep their slot, survive absence and update after joining", async t => {
  const dir = await mkdtemp(join(tmpdir(), "reserved-model-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "weights");
  const members = [{ host: "leaf", first: 0, count: 1 }, { slot: "west", first: 1, count: 1, reserved: true },
    { slot: "east", first: 2, count: 2, reserved: true }];
  const group = { ...shape, cpus: 6, members };
  const pack = models => packMemberModels(models, members);
  const west = weights(31, 2), east = weights(55, 3, true);
  const empty = pack([weights(1, 2), null, undefined]);
  const store = openPageModel(path, group);
  try { store.save(weights(2, 2), empty); } finally { store.close(); }

  const westSession = openPageModel(path, group);
  try {
    assert.deepEqual(unpackMemberModels(westSession.seed.secondary, members), [weights(1, 2), null, null]);
    westSession.save(weights(3, 2), pack([weights(4, 2), west, null]));
    westSession.save(weights(5, 2), pack([weights(6, 2), null, null]));
  } finally { westSession.close(); }

  const eastSession = openPageModel(path, { ...group, members: members.map(m => ({ ...m, member: "new endpoint" })) });
  try {
    assert.deepEqual(unpackMemberModels(eastSession.seed.secondary, members), [weights(6, 2), west, null]);
    assert.throws(() => eastSession.save(weights(7, 2), pack([weights(8, 2), weights(99, 2), null]), {}));
    eastSession.save(weights(9, 3, true), pack([weights(10, 3, true), null, east]));
    const corrupt = Buffer.from(east);
    corrupt[31] ^= 1;
    assert.throws(() => eastSession.save(weights(11, 3, true), pack([weights(12, 3, true), null, corrupt])), /Invalid/);
  } finally { eastSession.close(); }

  const resumed = openPageModel(path, group);
  try {
    assert.deepEqual(resumed.seed.primary, weights(9, 3, true));
    assert.deepEqual(unpackMemberModels(resumed.seed.secondary, members), [weights(10, 3, true), west, east]);
  } finally { resumed.close(); }
  for (const replacement of [{ ...members[1], slot: "north" }, { ...members[1], reserved: false }]) {
    assert.throws(() => openPageModel(path, { ...group, members: [members[0], replacement, members[2]] }), /different kernel or machine shape/);
  }
  const db = new DatabaseSync(path);
  try { assert.equal(db.prepare("SELECT count(*) AS n FROM model").get().n, 1); } finally { db.close(); }
  assert.deepEqual(await readdir(dir), ["weights"]);
});

test("only a reserved range can carry an absent model in a group frame", () => {
  const members = [{}, { reserved: true }];
  const present = weights(1);
  const partial = packMemberModels([present, null], members);
  assert.deepEqual(unpackMemberModels(partial, members), [present, null]);
  assert.throws(() => packMemberModels([present, null]), /size/);
  assert.throws(() => packMemberModels([null, null], members), /size/);
  assert.throws(() => packMemberModels([present, Buffer.alloc(0)], members), /size/);
  assert.throws(() => unpackMemberModels(partial, 2), /size/);
  assert.throws(() => unpackMemberModels(partial, [{ reserved: true }, {}]), /size/);
  assert.throws(() => unpackMemberModels(Buffer.concat([partial, Buffer.alloc(1)]), members), /Trailing/);
});

for (const version of [2, 3]) {
  test(`v${version} ownership transfer keeps role-specific portable coefficients and replaces the source only on a valid save`, async t => {
    const dir = await mkdtemp(join(tmpdir(), "transfer-model-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "model");
    const destination = { ...shape, kernel: "b".repeat(64), cpus: 40, primaryCpus: 20, memoryMiB: 3840 };
    const options = { modelTransferFrom: shape };
    assert.throws(() => openPageModel(path, destination, options), /existing two-host model/);
    assert.deepEqual(await readdir(dir), []);
    const observations = [60861471, 63228309];
    const donors = observations.map(n => {
      const original = weights(n, version, true);
      const bytes = Buffer.concat([original.subarray(0, 32), Buffer.alloc(5), original.subarray(32)]);
      bytes.writeUInt32LE(1, 24);
      bytes.writeUInt32LE(42, 32);
      bytes[36] = 8;
      for (let i = 0; i < (version === 3 ? 1307 : 91); i++) bytes.writeFloatLE(i + (n % 4) / 4, 45 + 4 * i);
      bytes.writeUInt32LE(crc32(bytes.subarray(0, -4)), bytes.length - 4);
      return bytes;
    });
    const placement = encodePlacement(createPlacement({ identities: ["a", "b"] }).state());
    const source = openPageModel(path, shape);
    try { source.save(...donors, placement); } finally { source.close(); }
    assert.throws(() => openPageModel(path, destination), /different kernel or machine shape/);
    assert.throws(() => openPageModel(path, destination, { modelTransferFrom: { ...shape, cpus: 8 } }), /requested transfer source/);
    assert.throws(() => openPageModel(path, { ...destination, members: [] }, options), /two-host destination/);
    const transfer = openPageModel(path, destination, options);
    const seeds = [transfer.seed.primary, transfer.seed.secondary];
    try {
      assert.equal(transfer.placement, undefined);
      assert.deepEqual(transfer.transfer, { source: shape, primaryObservations: String(observations[0]), secondaryObservations: String(observations[1]) });
      for (const [role, seed] of seeds.entries()) {
        assert.equal(seed.readUInt32LE(4), 3);
        assert.equal(seed.readUInt32LE(16), 61440);
        assert.equal(seed.readBigUInt64LE(20), 0n);
        assert.equal(seed.readBigUInt64LE(32), BigInt(observations[role]));
        for (let i = 0; i < 1307; i++) {
          const portable = i < 2 || (i >= 82 && i < (version === 2 ? 91 : 155));
          assert.equal(seed.readFloatLE(40 + 4 * i), portable ? donors[role].readFloatLE(45 + 4 * i) : 0);
        }
      }
      const untrained = Buffer.from(seeds[1]);
      untrained.writeBigUInt64LE(0n, 32);
      untrained.writeUInt32LE(crc32(untrained.subarray(0, -4)), untrained.length - 4);
      assert.throws(() => transfer.save(seeds[0], untrained), /lost transferred/);
    } finally { transfer.close(); }
    const preserved = openPageModel(path, shape);
    try {
      assert.deepEqual([preserved.seed.primary, preserved.seed.secondary], donors);
      assert.deepEqual(preserved.placement, placement);
    } finally { preserved.close(); }
    const ready = openPageModel(path, destination, options);
    try { ready.save(...seeds); } finally { ready.close(); }
    const exact = openPageModel(path, destination, options);
    try {
      assert.equal(exact.transfer, undefined);
      assert.equal(exact.placement, undefined);
      assert.deepEqual([exact.seed.primary, exact.seed.secondary], seeds);
    } finally { exact.close(); }
    assert.throws(() => openPageModel(path, shape), /different kernel or machine shape/);
    const db = new DatabaseSync(path);
    try { assert.equal(db.prepare("SELECT count(*) AS n FROM model").get().n, 1); } finally { db.close(); }
    assert.deepEqual(await readdir(dir), ["model"]);
  });
}
