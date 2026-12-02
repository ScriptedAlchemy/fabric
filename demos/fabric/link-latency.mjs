// Run via scripts/fabric-launch.mjs on two staged hosts.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { isIPv4 } from "node:net";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { openPeer } from "../../federation/fabric/transport.mjs";
import { stdioExchange } from "./exchange.mjs";

const [role, encoded] = process.argv.slice(2);
assert.ok(["primary", "secondary"].includes(role));
const spec = JSON.parse(Buffer.from(encoded, "base64"));
const exchange = stdioExchange();
const transport = { ...spec.transport, exchange };
const rounds = spec.rounds ?? 1000;
assert.ok(Number.isInteger(rounds) && rounds > 0 && rounds <= 100000);

async function openDatagrams() {
  assert.ok(isIPv4(transport.address) && isIPv4(transport.peerAddress));
  const socket = createSocket("udp4");
  try {
    socket.bind(0, transport.address);
    await once(socket, "listening");
    const port = Number(await exchange("udp-port", String(socket.address().port)));
    socket.connect(port, transport.peerAddress);
    await once(socket, "connect");
    if (role === "secondary") socket.on("message", data => socket.send(data));
    return {
      kind: "udp-probe",
      async echo(frame) {
        const signal = AbortSignal.timeout(500);
        socket.send(frame);
        try {
          while (true) {
            const [reply] = await once(socket, "message", { signal });
            if (reply.equals(frame)) return true;
          }
        } catch (error) {
          if (error.name === "AbortError" && signal.aborted) return false;
          throw error;
        }
      },
      close: () => socket.close(),
    };
  } catch (error) {
    socket.close();
    throw error;
  }
}

async function openStream() {
  const base = pathToFileURL(resolve(spec.manifest ?? "dist/node/mf-manifest.json"));
  const peer = await openPeer(role, transport, { base });
  const stream = peer.paging;
  if (role === "secondary") stream.pipe(stream, { end: false });
  const chunks = stream[Symbol.asyncIterator]();
  return {
    kind: peer.kind,
    async echo(frame) {
      stream.write(frame);
      let position = 0;
      while (position < frame.length) {
        const { value, done } = await chunks.next();
        assert.ok(!done && value.equals(frame.subarray(position, position + value.length)), "Incorrect echo");
        position += value.length;
      }
      return true;
    },
    close: peer.close,
  };
}

const link = transport.kind === "udp-probe" ? await openDatagrams() : await openStream();
try {
  await exchange("echo-ready", "ready");
  if (role === "primary") {
    for (const bytes of [64, 1200]) {
      const frame = randomBytes(bytes);
      const samples = [];
      for (let i = 0; i < rounds + 50; i++) {
        frame.writeUInt32BE(i);
        const start = process.hrtime.bigint();
        const received = await link.echo(frame);
        const us = Number(process.hrtime.bigint() - start) / 1000;
        if (i >= 50 && received) samples.push(us);
      }
      samples.sort((a, b) => a - b);
      const quantile = q => samples.length ? samples[Math.ceil(samples.length * q) - 1] : null;
      const record = { trial: spec.trial, role, phase: "echo", kind: link.kind, bytes, rounds,
        lost: rounds - samples.length, p50Us: quantile(.5), p95Us: quantile(.95), p99Us: quantile(.99) };
      console.log("RESULT " + JSON.stringify(record));
    }
  }
  await exchange("echo-finished", "done");
} finally {
  await link.close();
  process.stdin.destroy();
}
