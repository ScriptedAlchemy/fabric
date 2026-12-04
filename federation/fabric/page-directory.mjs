// The upstream pager sees one participant. Inside that participant a page is
// either exclusively writable by one member or readable by one or more members.
import { once } from "node:events";

const HELLO = 0x554b4602, LZ4 = HELLO + 1;
const WANT_READ = 1, WANT_WRITE = 2, GRANT_READ = 3, GRANT_WRITE = 4, UPGRADE = 5;
const SATISFIED = 6, RECALL_READ = 7, RECALL_WRITE = 8, INVALIDATE = 9, RETURN_READ = 10, RETURN_WRITE = 11;
const INVALIDATED = 12, QUIESCED = 13;
const compressed = 0x80000000;
const payloadOps = new Set([GRANT_READ, GRANT_WRITE, RETURN_READ, RETURN_WRITE]);
function check(value, reason) { if (!value) throw new Error(reason); }

export async function routePages(upstream, members, signal, onRegionOwners, onPrepareMember) {
  const sockets = [upstream, ...members], states = new Map(), ready = new Set(), stopped = new Set();
  const hello = new Map();
  let layout, codec, pageSize, pageCount, finished = false;
  const drained = new Map();
  const frameDrains = new Set();
  const barrier = Promise.withResolvers();
  const ownerIds = new Map(members.map((socket, i) => [socket, i + 2]));
  function regionOwners() {
    check(layout && !finished && !stopped.size, "Page directory is unavailable for residency sampling");
    const bytes = pageCount * pageSize, regionBytes = 65536;
    check(bytes <= 2 ** 32 && ownerIds.size <= 65534, "Region ownership hints require a wasm32-sized guest and representable member IDs");
    const owners = new Uint16Array(Math.ceil(bytes / regionBytes));
    const pages = regionBytes / pageSize;
    function exclusive(p) {
      if (p?.owner && !p.shared && !p.readers.size && !p.requests.length && !p.recall &&
          !p.revoking && !p.pulling && !p.invalidating.size && !p.owner.writableLength) return p.owner;
    }
    for (const [page, p] of states) {
      if (page % pages || page + pages > pageCount) continue;
      const owner = exclusive(p);
      if (!owner) continue;
      let offset = 1;
      while (offset < pages && exclusive(states.get(page + offset)) === owner) offset++;
      if (offset === pages) owners[page / pages] = ownerIds.get(owner);
    }
    return owners;
  }

  function send(socket, op, page, body) {
    const header = op + (body?.compressed ? compressed : 0);
    let frame = body?.frame;
    if (frame && !body.sentAs) {
      // Socket writes can retain this buffer. Only its first send can rewrite the header.
      frame.writeUInt32BE(header);
      body.sentAs = op;
    } else if (body?.sentAs !== op) frame = undefined;
    if (!frame) {
      frame = Buffer.allocUnsafe(8 + (body?.bytes.length ?? 0));
      frame.writeUInt32BE(header);
      frame.writeUInt32BE(page, 4);
      body?.bytes.copy(frame, 8);
    }
    if (!socket.write(frame)) {
      let drain = drained.get(socket);
      if (!drain) {
        drain = once(socket, "drain", { signal }).finally(() => drained.delete(socket));
        drain.catch(() => {});
        drained.set(socket, drain);
      }
      frameDrains.add(drain);
    }
  }
  function settle() {
    if (finished || stopped.size !== sockets.length) return;
    for (const p of states.values()) if (p.recall || p.pulling || p.revoking || p.requests.length) return;
    finished = true;
    for (const socket of sockets) send(socket, QUIESCED, 0);
    Promise.all(drained.values()).then(barrier.resolve, barrier.reject);
  }
  function advance(page, p) {
    while (!p.revoking && !p.invalidating.size && (p.recall || p.requests.length)) {
      const request = p.requests[0];
      const read = p.recall ? p.recall === RECALL_READ : request.op === WANT_READ;
      if (!p.recall && (p.owner === request.socket || (read && p.readers.has(request.socket)))) {
        p.requests.shift();
        send(request.socket, SATISFIED, page);
        continue;
      }
      if (p.owner) {
        p.revoking = read ? RECALL_READ : RECALL_WRITE;
        send(p.owner, p.revoking, page);
        return;
      }
      if (!read && p.readers.size) {
        for (const reader of p.readers) {
          if (!p.recall && reader === request.socket) continue;
          p.invalidating.add(reader);
          send(reader, INVALIDATE, page);
        }
        if (p.invalidating.size) {
          if (!p.recall && p.shared && !p.pulling) {
            p.pulling = WANT_WRITE;
            send(upstream, WANT_WRITE, page);
          }
          return;
        }
      }
      if (p.recall) {
        check(p.data, "directory recall without page bytes");
        if (p.recall === INVALIDATE) send(upstream, INVALIDATED, page);
        else send(upstream, read ? RETURN_READ : RETURN_WRITE, page, p.data);
        p.shared = read;
        if (!read) p.data = undefined;
        p.recall = 0;
      } else if (!p.data || (!read && p.shared)) {
        if (!p.pulling) {
          p.pulling = request.op;
          send(upstream, request.op, page);
        }
        return;
      } else {
        p.requests.shift();
        if (read) {
          p.readers.add(request.socket);
          send(request.socket, GRANT_READ, page, p.data);
        } else {
          p.owner = request.socket;
          if (p.readers.delete(p.owner)) send(p.owner, UPGRADE, page);
          else send(p.owner, GRANT_WRITE, page, p.data);
          p.data = undefined;
        }
      }
    }
    if (!p.data && !p.owner && !p.pulling && !p.requests.length && !p.recall) states.delete(page);
  }
  function receive(socket, op, page, body) {
    if (op === HELLO || op === LZ4) {
      check(page === 0 && !hello.has(socket), "invalid directory handshake");
      const bytes = body.bytes;
      const unit = Number(bytes.readBigUInt64BE()), size = Number(bytes.readBigUInt64BE(8));
      check([4096, 16384, 65536].includes(unit) && Number.isSafeInteger(size) && size > 0 && size % unit === 0 &&
        size / unit <= 0xffffffff && bytes.readBigUInt64BE(16) === BigInt(socket === upstream), "invalid pager geometry");
      if (!layout) { pageSize = unit; pageCount = size / unit; layout = bytes.subarray(0, 16); codec = op; }
      check(layout.equals(bytes.subarray(0, 16)) && op === codec, "directory members need matching page geometry and codec");
      hello.set(socket, bytes);
      if (hello.has(upstream)) for (const [peer, greeting] of hello) {
        if (ready.has(peer)) continue;
        const reply = Buffer.from(greeting);
        reply.writeBigUInt64BE(BigInt(peer !== upstream), 16);
        send(peer, op, 0, { bytes: reply });
        ready.add(peer);
      }
      return;
    }
    check(ready.has(socket) && page < pageCount && !finished, "invalid directory frame");
    if (op === QUIESCED) {
      check(!page && !stopped.has(socket), "invalid directory shutdown");
      stopped.add(socket); settle(); return;
    }
    let p = states.get(page);
    if (!p) { p = { requests: [], readers: new Set(), invalidating: new Set() }; states.set(page, p); }
    if (socket === upstream) {
      if (op === GRANT_READ || op === GRANT_WRITE || op === UPGRADE) {
        check(p.pulling && !p.owner && (op === UPGRADE ? p.shared && p.data : !p.data), "unexpected directory grant");
        check(op !== GRANT_READ || p.pulling === WANT_READ, "read grant for a pending write");
        p.pulling = false;
        p.shared = op === GRANT_READ;
        if (op !== UPGRADE) p.data = body;
      } else {
        check(!p.recall && (op === INVALIDATE ? p.shared : (op === RECALL_READ || op === RECALL_WRITE) && !p.shared) &&
          (p.owner || p.data), "unexpected directory recall");
        p.recall = op;
      }
    } else if (op === WANT_READ || op === WANT_WRITE) {
      check(!p.requests.some(r => r.socket === socket), "duplicate directory request");
      p.requests.push({ socket, op });
    } else if (op === INVALIDATED) {
      check(p.invalidating.delete(socket) && p.readers.delete(socket), "unexpected reader invalidation");
    } else {
      check(socket === p.owner && ((op === RETURN_WRITE && p.revoking === RECALL_WRITE) || (op === RETURN_READ && p.revoking === RECALL_READ)), "unexpected directory owner response");
      if (op === RETURN_READ) p.readers.add(socket);
      p.revoking = false;
      p.owner = undefined;
      p.data = body;
    }
    advance(page, p);
    settle();
  }
  async function consume(socket) {
    let partial, filled = 0;
    for await (let chunk of socket) {
      while (chunk.length) {
        let frame = chunk;
        if (partial) {
          const copied = chunk.copy(partial, filled, 0, partial.length - filled);
          filled += copied;
          chunk = chunk.subarray(copied);
          if (filled < partial.length) break;
          frame = partial;
          partial = undefined;
        }
        let needed = 8;
        if (frame.length >= needed) {
          const header = frame.readUInt32BE(), op = header & 0x7fffffff, encoded = header >= compressed;
          check(!encoded || payloadOps.has(op), "invalid compressed control frame");
          if (op === HELLO || op === LZ4) needed += 24;
          else if (payloadOps.has(op)) {
            check(ready.has(socket), "page before directory handshake");
            if (encoded) {
              needed += 4;
              if (frame.length >= needed) {
                const length = frame.readUInt32BE(8);
                check(codec === LZ4 && length > 0 && length + 4 < pageSize, "invalid compressed page");
                needed += length;
              }
            } else needed += pageSize;
          }
        }
        if (frame.length < needed) {
          // Fill the validated frame in place when a stream splits a page over many reads.
          partial = Buffer.allocUnsafe(needed);
          filled = frame.copy(partial);
          if (frame === chunk) break;
          continue;
        }
        if (frame === chunk) chunk = chunk.subarray(needed);
        frame = frame.subarray(0, needed);
        const header = frame.readUInt32BE();
        const body = needed > 8 ? { sentAs: 0, frame, bytes: frame.subarray(8), compressed: header >= compressed } : undefined;
        receive(socket, header & 0x7fffffff, frame.readUInt32BE(4), body);
        if (frameDrains.size) {
          // Each input waits only for the outputs its frame filled.
          const wait = Promise.all(frameDrains);
          frameDrains.clear();
          await wait;
        }
      }
    }
    check(finished && !partial, "participant disconnected from the page directory");
  }
  async function prepareMember(socket, member, signal) {
    const available = () => check(layout && ready.has(upstream) && !finished && !stopped.size, "Page directory is closing or uninitialized");
    available();
    check(Number.isSafeInteger(member) && member > 0 && member < 65535, "Invalid directory member ID");
    const disconnected = new AbortController();
    const closed = () => disconnected.abort(new Error("New member closed before page admission"));
    socket.on("end", closed).on("close", closed);
    const stop = signal ? AbortSignal.any([signal, disconnected.signal]) : disconnected.signal;
    try {
      const frame = Buffer.allocUnsafe(32);
      let offset = 0;
      while (offset < frame.length) {
        stop.throwIfAborted();
        if (socket.destroyed || socket.readableEnded) throw new Error("New member closed before page admission");
        const n = Math.min(socket.readableLength, frame.length - offset);
        if (n) {
          const chunk = socket.read(n);
          offset += chunk.copy(frame, offset);
        } else {
          await once(socket, "readable", { signal: stop });
        }
      }
      check(frame.readUInt32BE() === codec && frame.readUInt32BE(4) === 0 &&
        frame.subarray(8, 24).equals(layout) && frame.readBigUInt64BE(24) === 0n,
        "New pager needs the running geometry, codec and revoked secondary role");
      return () => {
        available();
        check(!socket.destroyed && !socket.readableEnded && !ownerIds.has(socket), "New member is unavailable");
        ownerIds.set(socket, member + 1);
        sockets.push(socket);
        receive(socket, codec, 0, { bytes: frame.subarray(8) });
        consume(socket).catch(barrier.reject);
      };
    } finally {
      socket.off("end", closed).off("close", closed);
    }
  }
  const abort = () => { for (const socket of sockets) socket.destroy(); };
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  onRegionOwners?.(regionOwners);
  onPrepareMember?.(prepareMember);
  try { await Promise.race([Promise.all(sockets.map(consume)), barrier.promise]); }
  catch (error) { abort(); throw error; }
  finally { finished = true; signal?.removeEventListener("abort", abort); }
}
