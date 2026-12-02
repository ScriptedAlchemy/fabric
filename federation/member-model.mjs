// Each native learner keeps its own access history. Length framing lets SQLite
// replace every participant's weights together in its existing single row.
export function packMemberModels(models) {
  const header = Buffer.alloc(4 * (models.length + 1));
  header.writeUInt32LE(models.length);
  for (const [i, bytes] of models.entries()) header.writeUInt32LE(bytes.length, 4 + i * 4);
  return Buffer.concat([header, ...models]);
}

export function unpackMemberModels(bytes, count) {
  let offset = (count + 1) * 4;
  if (bytes.length < offset || bytes.readUInt32LE() !== count) throw new Error("Invalid member model count");
  const models = [];
  for (let i = 0; i < count; i++) {
    const size = bytes.readUInt32LE(4 + i * 4);
    if (size < 36 || size > bytes.length - offset) throw new Error("Invalid member model size");
    models.push(bytes.subarray(offset, offset + size));
    offset += size;
  }
  if (offset !== bytes.length) throw new Error("Trailing member model data");
  return models;
}
