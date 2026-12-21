import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { JobId, ProviderId } from "@fabric/contract";
import { peerOperation } from "@fabric/contract/peer";
import { encodeSpanPeerOpen, SpanFrameReader, spanDataBytes, spanFrameParts, spanPeerControl, spanWindowBytes } from "@fabric/contract/span";
import type { SpanFrame } from "@fabric/contract/span";
import type { PeerSession } from "@fabric/peer";
import { spanStreams } from "../src/span-streams.ts";

// More than the 32 spare windows, so a queue that reserves two windows for each route overflows.
const routes = 40;
const wire = (...frames: SpanFrame[]) => Buffer.concat(frames.flatMap(frame => spanFrameParts(frame)));
const never = new Promise<never>(() => {});
const provider = (digit: string) => `SHA256:${digit.repeat(64)}` as ProviderId;
const command = { path: "sh", argv: ["sh"], env: [], cwd: "/" };
const chunk = Buffer.alloc(spanDataBytes);

for (const side of ["origin", "target"] as const) {
  test(`every window of every socket route fits the ${side} provider's queue while its writers are held`, async t => {
    const [alpha, beta] = [provider("a"), provider("b")];
    const jobs = [alpha, beta].map(id => ({ provider: id, job: randomUUID() as JobId }));
    const [origin, target] = jobs as [typeof jobs[0], typeof jobs[0]];
    const [own, other] = side === "origin" ? [origin, target] : [target, origin];
    const lost = new AbortController();
    let held = 0;
    // A stand-in for the pinned TLS session: the bind is answered and no stream frame is ever acknowledged.
    const session = { peer: other.provider, link: {}, frames: {
      signal: lost.signal, retain: () => () => {}, newStream: () => 7,
      exchange(call: { handle: number }, signal: AbortSignal) {
        if (call.handle === spanPeerControl.open) return Promise.resolve(Buffer.of(9, 0, 0, 0));
        held++;
        // Closing the link ends the wait, and with it the acknowledgement timer.
        return new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      },
    } } as unknown as PeerSession;
    const controller = new AbortController();
    const streams = spanStreams(own.provider, async () => session, routes);
    const ready = Promise.withResolvers<void>();
    const member = streams.add({ jobs, agentBytes: 1 }, own.job, alpha, controller, () => ready.resolve());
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
        Buffer.from(encodeSpanPeerOpen({ origin: origin.job, target: target.job, owner: alpha })), t.signal);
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

// More frames than a queue holds items, in far fewer bytes than one window.
const tinyWrites = 40_000;

for (const side of ["origin", "target"] as const) {
  test(`tiny writes and credits held at the ${side} provider keep their bytes, order and counts`, async t => {
    const [alpha, beta] = [provider("a"), provider("b")];
    const [origin, target] = [alpha, beta].map(id => ({ provider: id, job: randomUUID() as JobId })) as [
      { provider: ProviderId; job: JobId }, { provider: ProviderId; job: JobId }];
    const [own, other] = side === "origin" ? [origin, target] : [target, origin];
    const acknowledge = Promise.withResolvers<void>();
    const toPeer: SpanFrame[] = [], toGuest: SpanFrame[] = [];
    const peerReader = new SpanFrameReader(), guestReader = new SpanFrameReader();
    const session = { peer: other.provider, link: {}, frames: {
      signal: new AbortController().signal, retain: () => () => {}, newStream: () => 7,
      async exchange(call: { handle: number; body?: Uint8Array }) {
        if (call.handle === spanPeerControl.open) return Buffer.of(9, 0, 0, 0);
        const body = Buffer.from(call.body ?? []);
        await acknowledge.promise;
        peerReader.push(body, frame => { toPeer.push(frame); });
        return Buffer.alloc(0);
      },
    } } as unknown as PeerSession;
    const controller = new AbortController();
    const streams = spanStreams(own.provider, async () => session);
    const ready = Promise.withResolvers<void>();
    const member = streams.add({ jobs: [origin, target], agentBytes: 1 }, own.job, alpha, controller, () => ready.resolve());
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
        Buffer.from(encodeSpanPeerOpen({ origin: origin.job, target: target.job, owner: alpha })), t.signal);
    }
    await ready.promise;
    let bootstrap = 1;
    member.attach({ async write(data: Uint8Array) {
      const copy = Buffer.from(data);
      await acknowledge.promise;
      guestReader.push(copy.subarray(bootstrap), frame => { toGuest.push(frame); });
      bootstrap = 0;
    }, end: async () => {} } as never);

    const root = randomUUID(), id = randomUUID();
    const spawn: SpanFrame = { ...command, t: "spawn", id, root, stdin: "stream", sockets: 7 };
    const grant: SpanFrame = { t: "credit", id, fd: 0, bytes: spanWindowBytes };
    if (side === "origin") {
      await member.write(Buffer.concat([Buffer.of(0), wire({ ...command, t: "spawn", id: root, stdin: "null-device", supervise: true })]));
      member.output(wire(spawn));
      await member.write(wire({ t: "placed", id, provider: target.provider }));
      await peer(grant);
    } else {
      await member.write(Buffer.of(0));
      await peer(spawn);
      member.output(wire(grant));
    }
    const text = Buffer.from(Array.from({ length: tinyWrites }, (_, index) => index % 251));
    const tiny = (at: number) => text.subarray(at, at + 1);
    // Interleave every stream, so no two frames of one stream are ever neighbours in a queue.
    const fromStub: SpanFrame[] = [], fromTarget: SpanFrame[] = [];
    for (let at = 0; at < tinyWrites; at++) {
      fromTarget.push({ t: "out", id, fd: 1, data: tiny(at) }, { t: "out", id, fd: 2, data: tiny(at) }, { t: "credit", id, fd: 0, bytes: 1 });
      fromStub.push({ t: "in", id, data: tiny(at) }, { t: "credit", id, fd: 1, bytes: 1 }, { t: "credit", id, fd: 2, bytes: 1 });
      // A signal keeps its place in its process's stream.
      if (at === 9) fromStub.push({ t: "signal", id, signal: 10 });
    }
    fromStub.push({ t: "in-end", id });
    fromTarget.push({ t: "out-end", id, fd: 1 }, { t: "out-end", id, fd: 2 });
    // Chunks alternate, so credits never exceed the bytes already sent.
    const step = 3 * 1000;
    for (let at = 0; at < fromTarget.length || at < fromStub.length; at += step) {
      const input = fromStub.slice(at, at + step), output = fromTarget.slice(at, at + step);
      const inputs = input.filter(frame => frame.t !== "credit"), credits = input.filter(frame => frame.t === "credit");
      const outputs = output.filter(frame => frame.t !== "credit"), grants = output.filter(frame => frame.t === "credit");
      if (side === "origin") {
        if (inputs.length) member.output(wire(...inputs));
        if (output.length) await peer(...outputs, ...grants);
        if (credits.length) member.output(wire(...credits));
      } else {
        if (inputs.length) await peer(...inputs);
        if (output.length) member.output(wire(...outputs, ...grants));
        if (credits.length) await peer(...credits);
      }
      assert.equal(member.failure, undefined, `after ${at} frames`);
    }
    acknowledge.resolve();
    const [inputs, outputs] = side === "origin" ? [toPeer, toGuest] : [toGuest, toPeer];
    while (!inputs.some(frame => frame.t === "in-end") || outputs.filter(frame => frame.t === "out-end").length < 2) {
      assert.equal(member.failure, undefined);
      await new Promise(resolve => setImmediate(resolve));
    }
    await member.pair(other.provider)!.idle();
    const joined = (frames: SpanFrame[], fd: number) => Buffer.concat(frames.flatMap(frame =>
      frame.t === "in" && fd === 0 || frame.t === "out" && frame.fd === fd ? [frame.data] : []));
    const credited = (frames: SpanFrame[], fd: number) => frames.reduce((sum, frame) =>
      sum + (frame.t === "credit" && frame.fd === fd ? frame.bytes : 0), 0);
    assert.deepEqual(joined(inputs, 0), text);
    assert.deepEqual(joined(outputs, 1), text);
    assert.deepEqual(joined(outputs, 2), text);
    assert.deepEqual([credited(inputs, 1), credited(inputs, 2)], [tinyWrites, tinyWrites]);
    assert.equal(credited(outputs, 0), spanWindowBytes + tinyWrites);
    assert.equal(joined(inputs.slice(0, inputs.findIndex(frame => frame.t === "signal")), 0).length, 10);
    assert.equal(inputs.findIndex(frame => frame.t === "in-end") > inputs.findLastIndex(frame => frame.t === "in"), true);
    const transfer = member.pair(other.provider)!.transfer();
    assert.ok(transfer.kind === "span-link");
    assert.deepEqual(transfer.sent, side === "origin"
      ? { stdout: 0, stderr: 0, credit: 2 * tinyWrites, stdin: tinyWrites }
      : { stdout: tinyWrites, stderr: tinyWrites, credit: 0 });
  });
}
