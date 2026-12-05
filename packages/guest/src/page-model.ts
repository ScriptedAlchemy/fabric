import { ownershipParameterCount } from "./ownership-model.ts";
import { packMemberModels, unpackMemberModels } from "./member-model.ts";
import { statSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { crc32 } from "node:zlib";

import { isRecord } from "./wire.ts";
import type { MemberReservation } from "./member-model.ts";

interface ModelMember extends MemberReservation {
  host?: string | undefined;
  slot?: string | undefined;
  first: number;
  count: number;
}

interface ModelShape {
  kernel: string;
  cpus: number;
  primaryCpus: number;
  memoryMiB: number;
  numa?: boolean;
  members?: readonly ModelMember[];
}

type TransferShape = Omit<ModelShape, "numa" | "members"> & { numa: boolean; members?: never };

interface TransferReceipt {
  source: ModelShape;
  primaryObservations: string;
  secondaryObservations: string;
}

function isModelMember(value: unknown): value is ModelMember {
  return isRecord(value) && typeof value.first === "number" && typeof value.count === "number" &&
    (value.host === undefined || typeof value.host === "string") &&
    (value.slot === undefined || typeof value.slot === "string") &&
    (value.reserved === undefined || typeof value.reserved === "boolean");
}

function parseShape(identity: string): ModelShape {
  const value: unknown = JSON.parse(identity);
  if (isRecord(value) && typeof value.kernel === "string" && typeof value.cpus === "number" &&
      typeof value.primaryCpus === "number" && typeof value.memoryMiB === "number" &&
      (value.numa === undefined || typeof value.numa === "boolean") &&
      (value.members === undefined || Array.isArray(value.members) && value.members.every(isModelMember))) {
    return { kernel: value.kernel, cpus: value.cpus, primaryCpus: value.primaryCpus, memoryMiB: value.memoryMiB,
      ...(value.numa !== undefined && { numa: value.numa }), ...(value.members !== undefined && { members: value.members }) };
  }
  throw new Error("Invalid stored page model identity");
}

const require = createRequire(import.meta.url);
const applicationId = 0x554b4d31;

const logisticBytes = 8 + ownershipParameterCount * 4;
const maxBytes = 32 + 2048 * 18 + 4194304 * 5 + logisticBytes + 4;

export function decodePageModel(text: string, members = 1) {
  if (typeof text !== "string" || text.length > 4 * Math.ceil((members * (maxBytes + 4) + 4) / 3)) throw new Error("Invalid encoded page model");
  const bytes = Buffer.from(text, "base64");
  if (bytes.length < 36 || bytes.toString("base64") !== text) throw new Error("Invalid encoded page model");
  return bytes;
}

function validateNative(bytes: unknown, memoryMiB: number): asserts bytes is Buffer {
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

function validate(primary: Buffer, secondary: Buffer, memoryMiB: number, members?: readonly MemberReservation[]) {
  validateNative(primary, memoryMiB);
  const models = members ? unpackMemberModels(secondary, members) : [secondary];
  for (const [i, bytes] of models.entries()) {
    if (bytes === null && members?.[i]?.reserved) continue;
    validateNative(bytes, memoryMiB);
    // A dormant reservation may still carry an older supported learner format.
    const start = members?.[i]?.reserved === true ? 12 : 0;
    if (!primary.subarray(start, 20).equals(bytes.subarray(start, 20))) throw new Error("Pager model layouts differ across hosts");
  }
  return models;
}

function reservedSeeds(members: readonly MemberReservation[] | undefined, models: readonly (Buffer | null)[]) {
  const seeds = new Map<number, Buffer>();
  for (const [i, member] of (members ?? []).entries()) {
    const model = models[i];
    if (member.reserved && model) seeds.set(i, Buffer.from(model));
  }
  return seeds;
}

function checksum(identity: string, primary: Buffer, secondary: Buffer) {
  return createHash("sha256").update(identity).update(primary).update(secondary).digest("hex");
}

function portableSeed(bytes: Buffer, memoryMiB: number) {
  const version = bytes.readUInt32LE(4), pageSize = bytes.readUInt32LE(12);
  const pages = memoryMiB * 1048576 / pageSize;
  if (version < 2 || !(bytes.readUInt32LE(8) & 2)) throw new Error("Page model has no logistic ownership training to transfer");
  if (!Number.isSafeInteger(pages) || pages <= 0 || pages > 0xffffffff) throw new RangeError("Invalid destination page count");
  const seed = Buffer.alloc(36 + logisticBytes);
  [0x4d504b55, 3, 2, pageSize, pages].forEach((word, i) => seed.writeUInt32LE(word, 4 * i));
  seed.fill(6, 28, 32);
  const weights = bytes.length - 4 - 4 * (version === 2 ? 91 : ownershipParameterCount);
  bytes.copy(seed, 32, weights - 8, weights);
  // Bias, score and context have stable meanings. Page hashes, interactions and measured link costs do not.
  const ranges: [number, number][] = [[0, 2], [82, version === 2 ? 91 : 155]];
  for (const [from, to] of ranges) {
    for (let i = from; i < to; i++) {
      if (!(Math.abs(bytes.readFloatLE(weights + i * 4)) <= 3.4028234663852886e38 / 8)) throw new Error("Invalid logistic coefficient");
    }
    bytes.copy(seed, 40 + from * 4, weights + from * 4, weights + to * 4);
  }
  seed.writeUInt32LE(crc32(seed.subarray(0, -4)), seed.length - 4);
  return seed;
}

function sourceIdentity(shape: TransferShape) {
  if (!shape || !/^[a-f0-9]{64}$/.test(shape.kernel) || typeof shape.numa !== "boolean" ||
      !Number.isSafeInteger(shape.cpus) || !Number.isSafeInteger(shape.primaryCpus) ||
      shape.primaryCpus < 1 || shape.primaryCpus >= shape.cpus || !Number.isSafeInteger(shape.memoryMiB) ||
      shape.memoryMiB < 1 || shape.members !== undefined) throw new TypeError("Ownership transfer requires the exact two-host source shape");
  const { kernel, cpus, primaryCpus, memoryMiB, numa } = shape;
  return JSON.stringify({ kernel, cpus, primaryCpus, memoryMiB, numa });
}

interface PageModelStore {
  seed: { primary: Buffer; secondary: Buffer } | undefined;
  transfer: TransferReceipt | undefined;
  save(primary: Buffer, secondary: Buffer): void;
  close(): void;
}

export function openPageModel(path: string, shape: ModelShape, options?: { modelTransferFrom?: never }): PageModelStore;
export function openPageModel(path: string, shape: ModelShape & { members?: never }, options: { modelTransferFrom: TransferShape }): PageModelStore;
export function openPageModel(path: string, { kernel, cpus, primaryCpus, memoryMiB, numa, members: ranges }: ModelShape,
  { modelTransferFrom }: { modelTransferFrom?: TransferShape } = {}): PageModelStore {
  if (typeof path !== "string" || !path || path === ":memory:") throw new Error("Expected a persistent model file path");
  const { DatabaseSync }: typeof import("node:sqlite") = require("node:sqlite");
  const emptyFile = !statSync(path, { throwIfNoEntry: false })?.size;
  const source = modelTransferFrom === undefined ? undefined : sourceIdentity(modelTransferFrom);
  if (source && (ranges || emptyFile)) throw new Error("Ownership transfer needs an existing two-host model and two-host destination");
  const members = ranges?.map(({ host, slot, first, count, reserved }) => reserved === true
    ? { slot: slot ?? host, first, count, reserved: true }
    : { host, first, count });
  const identity = JSON.stringify({ kernel, cpus, primaryCpus, memoryMiB, numa: Boolean(numa), ...(members && { members }) });
  const db = new DatabaseSync(path);
  try {
    // SQLite retains this single-writer lock across commits and releases it if the process dies.
    db.exec("PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_size_limit=0; BEGIN EXCLUSIVE");
    const id = db.prepare("PRAGMA application_id").get()?.application_id;
    if (id === 0 && emptyFile && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
      db.exec(`PRAGMA application_id=${applicationId};
        CREATE TABLE model (id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT NOT NULL,
          p BLOB NOT NULL, s BLOB NOT NULL, digest TEXT NOT NULL) STRICT`);
    } else if (id !== applicationId) {
      throw new Error("Unrecognized page model file");
    }
    const row = db.prepare("SELECT identity, p, s, digest FROM model WHERE id=1").get();
    if (source && !row) throw new Error("Missing source page model for ownership transfer");
    let seed: PageModelStore["seed"], transfer: PageModelStore["transfer"];
    let retained = new Map<number, Buffer>();
    if (row) {
      if (typeof row.identity !== "string" || !(row.p instanceof Uint8Array) || !(row.s instanceof Uint8Array)) {
        throw new Error("Invalid stored page model row");
      }
      const primary = Buffer.from(row.p), secondary = Buffer.from(row.s);
      if (checksum(row.identity, primary, secondary) !== row.digest) throw new Error("Page model checksum mismatch");
      const previous = parseShape(row.identity);
      const models = validate(primary, secondary, previous.memoryMiB, previous.members);
      if (identity === row.identity) {
        seed = { primary, secondary };
        retained = reservedSeeds(members, models);
      } else if (source) {
        if (source !== row.identity) throw new Error("Stored page model differs from the requested transfer source");
        seed = { primary: portableSeed(primary, memoryMiB), secondary: portableSeed(secondary, memoryMiB) };
        transfer = { source: previous, primaryObservations: seed.primary.readBigUInt64LE(32).toString(),
          secondaryObservations: seed.secondary.readBigUInt64LE(32).toString() };
      } else {
        throw new Error("Page model belongs to a different kernel or machine shape");
      }
    }
    db.exec("COMMIT");
    const put = db.prepare(`INSERT INTO model(id,identity,p,s,digest) VALUES (1,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET identity=excluded.identity, p=excluded.p, s=excluded.s, digest=excluded.digest`);
    return {
      seed, transfer,
      save(primary, secondary) {
        const models = validate(primary, secondary, memoryMiB, members);
        const updated = new Map(retained);
        let merge = false;
        for (const [i, member] of (members ?? []).entries()) {
          if (!member.reserved) continue;
          const current = models[i], previous = retained.get(i);
          if (current) updated.set(i, Buffer.from(current));
          else if (previous) {
            models[i] = previous;
            if (!primary.subarray(12, 20).equals(previous.subarray(12, 20))) throw new Error("Pager model layouts differ across hosts");
            merge = true;
          }
        }
        if (merge) secondary = packMemberModels(models, members);
        if (transfer) {
          const observations: [Buffer, string][] = [[primary, transfer.primaryObservations], [secondary, transfer.secondaryObservations]];
          for (const [bytes, prior] of observations) {
            if (bytes.readUInt32LE(4) !== 3 || bytes.readBigUInt64LE(bytes.length - 4 - logisticBytes) < BigInt(prior)) {
              throw new Error("Destination checkpoint lost transferred ownership observations");
            }
          }
        }
        put.run(identity, primary, secondary, checksum(identity, primary, secondary));
        retained = updated;
      },
      close() { db.close(); },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
