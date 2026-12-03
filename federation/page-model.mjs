import { decodePlacement } from "./fabric/placement.mjs";
import { ownershipParameterCount } from "./ownership-model.mjs";
import { unpackMemberModels } from "./member-model.mjs";
import { statSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { crc32 } from "node:zlib";

const require = createRequire(import.meta.url);
const applicationId = 0x554b4d31;

const logisticBytes = 8 + ownershipParameterCount * 4;
const maxBytes = 32 + 2048 * 18 + 4194304 * 5 + logisticBytes + 4;

export function decodePageModel(text, members = 1) {
  if (typeof text !== "string" || text.length > 4 * Math.ceil((members * (maxBytes + 4) + 4) / 3)) throw new Error("Invalid encoded page model");
  const bytes = Buffer.from(text, "base64");
  if (bytes.length < 36 || bytes.toString("base64") !== text) throw new Error("Invalid encoded page model");
  return bytes;
}

function validate(primary, secondary, memoryMiB, members) {
  const models = members ? unpackMemberModels(secondary, members.length) : [secondary];
  for (const bytes of [primary, ...models]) {
    if (!Buffer.isBuffer(bytes) || bytes.length < 36 || bytes.length > maxBytes ||
        bytes.readUInt32LE(0) !== 0x4d504b55 || ![1, 2, 3].includes(bytes.readUInt32LE(4)) ||
        bytes.readUInt32LE(8) > 3 || ![4096, 16384, 65536].includes(bytes.readUInt32LE(12)) ||
        bytes.readUInt32LE(12) * bytes.readUInt32LE(16) !== memoryMiB * 1048576 ||
        36 + 18 * bytes.readUInt32LE(20) + 5 * bytes.readUInt32LE(24) +
          (bytes.readUInt32LE(4) === 3 ? logisticBytes : bytes.readUInt32LE(4) === 2 ? 8 + 91 * 4 : 0) !== bytes.length ||
        crc32(bytes.subarray(0, -4)) !== bytes.readUInt32LE(bytes.length - 4)) {
      throw new Error("Invalid or incompatible native page model");
    }
  }
  if (!models.every(bytes => primary.subarray(0, 20).equals(bytes.subarray(0, 20)))) throw new Error("Pager model layouts differ across hosts");
}

function checksum(identity, primary, secondary) {
  return createHash("sha256").update(identity).update(primary).update(secondary).digest("hex");
}

export function openPageModel(path, { kernel, cpus, primaryCpus, memoryMiB, numa, members }, { resumePlacement = false } = {}) {
  if (typeof path !== "string" || !path || path === ":memory:") throw new Error("Expected a persistent model file path");
  const { DatabaseSync } = require("node:sqlite");
  const emptyFile = !statSync(path, { throwIfNoEntry: false })?.size;
  const db = new DatabaseSync(path);
  const identity = JSON.stringify({ kernel, cpus, primaryCpus, memoryMiB, numa: Boolean(numa), ...(members && { members: members.map(({ host, first, count }) => ({ host, first, count })) }) });
  try {
    // SQLite retains this single-writer lock across commits and releases it if the process dies.
    db.exec("PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_size_limit=0; BEGIN EXCLUSIVE");
    const id = db.prepare("PRAGMA application_id").get().application_id;
    if (id === 0 && emptyFile && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
      db.exec(`PRAGMA application_id=${applicationId};
        CREATE TABLE model (id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT NOT NULL,
          p BLOB NOT NULL, s BLOB NOT NULL, digest TEXT NOT NULL) STRICT`);
    } else if (id !== applicationId) {
      throw new Error("Unrecognized page model file");
    }
    // Files written before placement learning gain the column here. Earlier
    // readers name their columns, so they still open the result.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('model') WHERE name='placement'").get()) {
      db.exec("ALTER TABLE model ADD COLUMN placement BLOB");
    }
    const row = db.prepare("SELECT identity, p, s, digest, placement FROM model WHERE id=1").get();
    let seed;
    const placement = row?.placement ? Buffer.from(row.placement) : undefined;
    if (row) {
      const primary = Buffer.from(row.p), secondary = Buffer.from(row.s);
      if (checksum(row.identity, primary, secondary) !== row.digest) throw new Error("Page model checksum mismatch");
      const previous = JSON.parse(row.identity);
      validate(primary, secondary, previous.memoryMiB, previous.members);
      if (identity === row.identity) seed = { primary, secondary };
      else if (!resumePlacement || previous.kernel !== kernel || !placement || !decodePlacement(placement).pairs) {
        throw new Error("Page model belongs to a different kernel or machine shape");
      }
      // Only named placement pairs survive a topology change. Native page
      // scores and member blobs belong to the old address space and slot order.
    }
    db.exec("COMMIT");
    // A session without a placement learner keeps the stored placement state.
    const put = db.prepare(`INSERT INTO model(id,identity,p,s,digest,placement) VALUES (1,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET identity=excluded.identity, p=excluded.p, s=excluded.s, digest=excluded.digest,
        placement=COALESCE(excluded.placement, placement)`);
    return {
      seed,
      // Opaque bytes of federation/fabric/placement.mjs, which carry their own version and checksum.
      placement,
      save(primary, secondary, placement) {
        validate(primary, secondary, memoryMiB, members);
        put.run(identity, primary, secondary, checksum(identity, primary, secondary), placement ?? null);
      },
      close() { db.close(); },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
