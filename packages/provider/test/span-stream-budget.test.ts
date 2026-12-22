import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { parseJobId, parseProviderId } from "@fabric/contract";
import { peerOperation } from "@fabric/contract/peer";
import { encodeSpanPeerOpen, spanDataBytes, spanFrameParts, spanPeerControl, spanWindowBytes } from "@fabric/contract/span";
import type { SpanFrame } from "@fabric/contract/span";
import type { PeerSession } from "@fabric/peer";
import { spanStreams } from "../src/span-streams.ts";

// More than the 32 spare windows, so a queue that reserves two windows for each route overflows.
const routes = 40;
const wire = (...frames: SpanFrame[]) => Buffer.concat(frames.flatMap(frame => spanFrameParts(frame)));
const never = new Promise<never>(() => {});
function memberJob(digit: string) {
  const provider = parseProviderId(`SHA256:${digit.repeat(64)}`), job = parseJobId(randomUUID());
  assert(provider.ok && job.ok);
  return { provider: provider.value, job: job.value };
}
const command = { path: "sh", argv: ["sh"], env: [], cwd: "/" };
const chunk = Buffer.alloc(spanDataBytes);

for (const side of ["origin", "target"] as const) {
  test(`every window of every socket route fits the ${side} provider's queue while its writers are held`, async t => {
    const origin = memberJob("a"), target = memberJob("b"), jobs = [origin, target];
    const [own, other] = side === "origin" ? [origin, target] : [target, origin];
    const lost = new AbortController();
    let held = 0;
    // A stand-in for the pinned TLS session: the bind is answered and no stream frame is ever acknowledged.
    const session = { peer: other.provider, link: {}, frames: {
      signal: lost.signal, retain: () => () => {}, newStream: () => 7,
      exchange(call: { handle: number }) {
        if (call.handle === spanPeerControl.open) return Promise.resolve(Buffer.of(9, 0, 0, 0));
        held++;
        return never;
      },
    } } as unknown as PeerSession;
    const controller = new AbortController();
    const streams = spanStreams(own.provider, async () => session, routes);
    const ready = Promise.withResolvers<void>();
    const member = streams.add({ jobs, agentBytes: 1 }, own.job, origin.provider, controller, () => ready.resolve());
    t.after(() => { controller.abort(); member.dispose(); });
    member.admitted();
    let sequence = 0n;
    const peer = async (...frames: SpanFrame[]) => {
      const reply = await streams.handle(session, { operation: peerOperation.spanLink, stream: 9, handle: spanPeerControl.frames,
        offset: ++sequence, requested: 0 } as never, wire(...frames), t.signal);
      assert.deepEqual(reply, {}, member.failure?.message);
    };
    if (side === "origin") {
      await streams.handle(session, { operation: peerOperation.spanLink, stream: 9, handle: spanPeerControl.open, offset: 0n, requested: 0 } as never,
        Buffer.from(encodeSpanPeerOpen({ origin: origin.job, target: target.job, owner: origin.provider })), t.signal);
    }
    await ready.promise;
    let guestWrites = 0;
    member.attach({ write() { guestWrites++; return never; }, end: async () => {} } as never);

    const root = randomUUID();
    if (side === "origin") await member.write(Buffer.concat([Buffer.of(0), wire({ ...command, t: "spawn", id: root, stdin: "null-device", supervise: true })]));
    for (let index = 0; index < routes; index++) {
      const id = randomUUID();
      const spawn: SpanFrame = { ...command, t: "spawn", id, root, stdin: "stream", sockets: 7 };
      const credit: SpanFrame = { t: "credit", id, fd: 0, bytes: spanWindowBytes };
      if (side === "origin") {
        member.output(wire(spawn));
        await member.write(wire({ t: "placed", id, provider: target.provider }));
        await peer(credit);
      } else {
        await peer(spawn);
        member.output(wire(credit));
      }
      for (let sent = 0; sent < spanWindowBytes; sent += chunk.length) {
        const input: SpanFrame = { t: "in", id, data: chunk };
        const output = ([1, 2] as const).map((fd): SpanFrame => ({ t: "out", id, fd, data: chunk }));
        if (side === "origin") {
          member.output(wire(input));
          await peer(...output);
        } else {
          await peer(input);
          member.output(wire(...output));
        }
      }
      assert.equal(member.failure, undefined, `route ${index + 1}`);
    }
    assert.equal(held, 1, "the peer writer is still waiting for its first acknowledgement");
    assert.equal(guestWrites, 1, "the guest writer is still waiting for its first write");
    assert.equal(controller.signal.aborted, false);
  });
}
