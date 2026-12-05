export interface MemberReservation {
  reserved?: boolean | undefined;
}

// Each native learner keeps its own access history. A reserved slot with no
// checkpoint yet has a zero-length entry, so later slots keep their indexes.
export function packMemberModels(models: readonly (Buffer | null | undefined)[], members?: readonly MemberReservation[]) {
  if (members && members.length !== models.length) throw new Error("Invalid member model count");
  const header = Buffer.alloc(4 * (models.length + 1));
  header.writeUInt32LE(models.length);
  const chunks: Buffer[] = [header];
  for (const [i, bytes] of models.entries()) {
    if (bytes == null && members?.[i]?.reserved === true) continue;
    if (!Buffer.isBuffer(bytes) || bytes.length < 36) throw new Error("Invalid member model size");
    header.writeUInt32LE(bytes.length, 4 + i * 4);
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

export function unpackMemberModels(bytes: Buffer, members: number | readonly MemberReservation[]) {
  const count = typeof members === "number" ? members : members.length;
  let offset = (count + 1) * 4;
  if (bytes.length < offset || bytes.readUInt32LE() !== count) throw new Error("Invalid member model count");
  const models = [];
  for (let i = 0; i < count; i++) {
    const size = bytes.readUInt32LE(4 + i * 4);
    if (size === 0 && typeof members !== "number" && members[i]?.reserved === true) {
      models.push(null);
      continue;
    }
    if (size < 36 || size > bytes.length - offset) throw new Error("Invalid member model size");
    models.push(bytes.subarray(offset, offset + size));
    offset += size;
  }
  if (offset !== bytes.length) throw new Error("Trailing member model data");
  return models;
}
