import { once } from "node:events";
import { lstat } from "node:fs/promises";
import { connect } from "node:net";
import { dirname, isAbsolute } from "node:path";
import { addAbortSignal } from "node:stream";
import { types } from "node:util";

// native/pager.cc sends big-endian (op, page) headers and one optional page per frame.
const HELLO = 0x554b4602, HELLO_LZ4 = 0x554b4603, COMPRESSED = 0x80000000;
const WANT_READ = 1, WANT_WRITE = 2, GRANT_READ = 3, GRANT_WRITE = 4, UPGRADE = 5, SATISFIED = 6;
const RECALL_WRITE = 8, INVALIDATE = 9, RETURN_WRITE = 11, INVALIDATED = 12, QUIESCED = 13;
const leased = new WeakSet();

function check(ok, message) {
  if (!ok) throw new Error(message);
}

async function privateSocket(path, signal) {
  check(isAbsolute(path), "Expected an absolute Unix socket path");
  const [directory, socket] = await Promise.all([lstat(dirname(path)), lstat(path)]);
  const uid = process.getuid();
  check(directory.isDirectory() && directory.uid === uid && !(directory.mode & 0o077) &&
    socket.isSocket() && socket.uid === uid, "Expected a Unix socket inside an owner-only directory");
  const stream = connect({ path, signal });
  // Reads and writes propagate transport errors, including failures during a codec call.
  stream.on("error", () => {});
  try {
    await once(stream, "connect");
    return stream;
  } catch (error) {
    stream.destroy();
    throw error;
  }
}

function reader(stream) {
  const chunks = stream[Symbol.asyncIterator]();
  let spare = Buffer.alloc(0);
  return async size => {
    const result = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      if (!spare.length) {
        const chunk = await chunks.next();
        check(!chunk.done, "Page peer disconnected before completing the lease");
        spare = chunk.value;
      }
      const count = spare.copy(result, offset, 0, size - offset);
      spare = spare.subarray(count);
      offset += count;
    }
    return result;
  };
}

function send(stream, op, page, payload) {
  const frame = Buffer.allocUnsafe(8 + (payload?.length ?? 0));
  frame.writeUInt32BE(op, 0);
  frame.writeUInt32BE(page, 4);
  payload?.copy(frame, 8);
  return new Promise((resolve, reject) => stream.write(frame, error => error ? reject(error) : resolve()));
}

/**
 * Lend a quiescent shared Wasm memory to one native Linux secondary until its pager.close().
 * The caller must stop all local reads, writes and memory growth for the entire promise.
 * Dirty returns are staged until every outstanding grant has been revoked.
 * Connect through `socketPath`, or pass an already connected `stream`
 * (for example the paging stream of an RDMA fabric transport).
 */
export async function serveQuiescentMemory(memory, { socketPath, stream: connected, pageSize = 65536, codec, signal }) {
  signal?.throwIfAborted();
  check(memory instanceof WebAssembly.Memory && types.isSharedArrayBuffer(memory.buffer), "Expected shared Wasm memory");
  check([4096, 16384, 65536].includes(pageSize), "Unsupported peer page size");
  const bytes = Buffer.from(memory.buffer);
  const pages = bytes.length / pageSize;
  check(Number.isInteger(pages) && pages > 0 && pages <= 0xffffffff, "Incompatible page layout");
  check(!codec || (typeof codec.encode === "function" && typeof codec.decode === "function"), "Invalid page codec");
  check(!leased.has(memory), "Wasm memory already lent to a peer");
  leased.add(memory);
  let stream;
  try {
    stream = connected ?? await privateSocket(socketPath, signal);
    if (connected) {
      stream.on("error", () => {});
      if (signal) addAbortSignal(signal, stream);
    }
    const read = reader(stream);
    const hello = Buffer.alloc(24);
    hello.writeBigUInt64BE(BigInt(pageSize), 0);
    hello.writeBigUInt64BE(BigInt(bytes.length), 8);
    hello.writeBigUInt64BE(1n, 16);
    await send(stream, codec ? HELLO_LZ4 : HELLO, 0, hello);
    const header = await read(8);
    const version = header.readUInt32BE();
    check((version === HELLO || version === HELLO_LZ4) && !header.readUInt32BE(4), "Invalid peer handshake");
    hello.writeBigUInt64BE(0n, 16);
    check(hello.equals(await read(24)), "Incompatible peer page size, region size or role");
    const stats = { compressionNegotiated: Boolean(codec && version === HELLO_LZ4),
      rawSent: 0, compressedSent: 0, wireBytesSent: 0, rawReceived: 0, compressedReceived: 0, wireBytesReceived: 0 };
    const grants = new Map();
    for (;;) {
      const request = await read(8);
      const op = request.readUInt32BE(), page = request.readUInt32BE(4);
      if (op === QUIESCED && !page) break;
      check((op === WANT_READ || op === WANT_WRITE) && page < pages, "Invalid page demand");
      const access = grants.get(page);
      if (access) {
        if (access === GRANT_READ && op === WANT_WRITE) {
          await send(stream, UPGRADE, page);
          grants.set(page, GRANT_WRITE);
        } else {
          await send(stream, SATISFIED, page);
        }
        continue;
      }
      const grant = op === WANT_READ ? GRANT_READ : GRANT_WRITE;
      const data = bytes.subarray(page * pageSize, (page + 1) * pageSize);
      const block = stats.compressionNegotiated ? await codec.encode(Buffer.from(data)) : null;
      if (block != null) check(Buffer.isBuffer(block), "Expected a raw LZ4 block Buffer");
      if (block?.length > 0 && block.length + 4 < pageSize) {
        const payload = Buffer.allocUnsafe(4 + block.length);
        payload.writeUInt32BE(block.length);
        block.copy(payload, 4);
        await send(stream, grant + COMPRESSED, page, payload);
        stats.compressedSent++;
        stats.wireBytesSent += payload.length;
      } else {
        await send(stream, grant, page, data);
        stats.rawSent++;
        stats.wireBytesSent += pageSize;
      }
      grants.set(page, grant);
    }

    const dirty = new Map();
    for (const [page, grant] of grants) {
      const written = grant === GRANT_WRITE;
      await send(stream, written ? RECALL_WRITE : INVALIDATE, page);
      const reply = await read(8);
      const flags = reply.readUInt32BE();
      const encoded = flags >= COMPRESSED;
      check(reply.readUInt32BE(4) === page && flags - (encoded ? COMPRESSED : 0) === (written ? RETURN_WRITE : INVALIDATED),
        "Invalid page recall response");
      check(!encoded || (written && stats.compressionNegotiated), "Unexpected compressed recall");
      if (!written) continue;
      if (encoded) {
        const size = (await read(4)).readUInt32BE();
        check(size > 0 && size + 4 < pageSize, "Invalid LZ4 block length");
        const decoded = await codec.decode(await read(size), pageSize);
        check(Buffer.isBuffer(decoded) && decoded.length === pageSize, "Incorrect decoded page length");
        dirty.set(page, Buffer.from(decoded));
        stats.compressedReceived++;
        stats.wireBytesReceived += size + 4;
      } else {
        dirty.set(page, await read(pageSize));
        stats.rawReceived++;
        stats.wireBytesReceived += pageSize;
      }
    }
    check(memory.buffer.byteLength === bytes.length, "Local memory grew during the lease");
    await send(stream, QUIESCED, 0);
    signal?.throwIfAborted();
    for (const [page, data] of dirty) data.copy(bytes, page * pageSize);
    return stats;
  } finally {
    stream?.destroy();
    leased.delete(memory);
  }
}
