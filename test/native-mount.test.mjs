import "./private-home.mjs";
import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import test from "node:test";
import { serveNativeMount } from "@fabric/guest/native-mount";

const msize = 1 << 20;
const u16 = value => { const bytes = Buffer.alloc(2); bytes.writeUInt16LE(value); return bytes; };
const u32 = value => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); return bytes; };
const u64 = value => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(BigInt(value)); return bytes; };
const text = value => Buffer.concat([u16(Buffer.byteLength(value)), Buffer.from(value)]);
function message(type, tag, ...fields) {
  const body = Buffer.concat(fields);
  return Buffer.concat([u32(7 + body.length), Buffer.of(type), u16(tag), body]);
}

/** A mount socket whose guest can stop reading replies until the test lets it read again. */
function guestSocket() {
  const held = [];
  const replies = [];
  let reading = true, waiting;
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, written) {
      replies.push(chunk);
      waiting?.resolve();
      if (reading) written();
      else held.push(written);
    },
  });
  return {
    socket,
    /** Send a request and wait for its reply, as a 9p client does before it uses a new fid. */
    async call(frame) {
      waiting = Promise.withResolvers();
      socket.push(frame);
      await waiting.promise;
      const reply = replies.pop();
      assert.notEqual(reply[4], 7, `request type ${frame[4]} failed with errno ${reply.readUInt32LE(7)}`);
    },
    send: frame => socket.push(frame),
    stall() { reading = false; },
    read() {
      reading = true;
      for (const written of held.splice(0)) written();
    },
  };
}

// The server reopened a request slot when its handler returned, not when its reply was written. A guest that
// stopped reading while it kept sending reads made the host hold every reply.
test("a mount whose guest stops reading holds back new requests instead of queueing their replies", async () => {
  const guest = guestSocket();
  let reads = 0;
  const allRead = Promise.withResolvers();
  const fs = {
    getattr: path => path === "/" ? { type: "dir", mode: 0o755 } : { type: "file", mode: 0o644, size: 64 * msize },
    readdir: () => [{ name: "data", type: "file" }],
    open: () => ({
      read(_offset, length) {
        if (++reads === 40) allRead.resolve();
        return new Uint8Array(length);
      },
    }),
  };
  const close = serveNativeMount(guest.socket, fs, true);
  await guest.call(message(100, 0xffff, u32(msize), text("9P2000.L")));
  await guest.call(message(104, 1, u32(0), u32(0xffffffff), text("root"), text("fs1"), u32(0)));
  await guest.call(message(110, 2, u32(0), u32(1), u16(1), text("data")));
  await guest.call(message(12, 3, u32(1), u32(0)));
  guest.stall();
  for (let tag = 10; tag < 50; tag++) guest.send(message(116, tag, u32(1), u64(0), u32(msize - 24)));
  // Let every request the server will start reach the backend.
  for (let turn = 0; turn < 100; turn++) await new Promise(resolve => setImmediate(resolve));
  // Each read that ran made a reply of up to one message, so this also bounds the replies waiting for the guest.
  assert.ok(reads > 0 && reads <= 16, `${reads} reads reached the backend while the guest read no reply`);
  guest.read();
  await allRead.promise;
  guest.socket.push(null);
  await close();
});
