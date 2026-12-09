import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { openPeerMount } from "@fabric/client/peer-mount";
import { requestFileGrant } from "@fabric/client/file-grants";
import { parseExportName, parseJobId } from "@fabric/contract";
import { httpRequest, membershipReply } from "@fabric/contract/membership-tls";
import { peerOperation } from "@fabric/contract/peer";
import { declaredLinks } from "@fabric/contract/transports";
import { probeTransports, rootRdmaHelper } from "@fabric/guest/rdma";
import { PeerSessions } from "@fabric/peer";
import { peerTimingBytes } from "@fabric/peer/native";
import { fabricHome, providerIdentity } from "@fabric/provider/provider-identity";
import { nodeAssetBase } from "../../packages/cli/src/build-dir.ts";
import { discoverMembership } from "../../packages/cli/src/membership.ts";
import { nativePeer } from "../../packages/cli/src/peer.ts";
import { engine, floorMiB, mib, requirePageSize, resources, schedstat, snapshot } from "./common.mjs";

const [action, name, rawCount = "10000"] = process.argv.slice(2);
requirePageSize();

async function exporterSnapshot(pid) {
  const response = await httpRequest({ socketPath: join(fabricHome(), "control.sock"), path: "/peer-sessions", method: "GET" });
  const { sessions } = await membershipReply(response, bytes => JSON.parse(Buffer.from(bytes)), 64 * 1024);
  const native = sessions.filter(session => session.native).map(session => session.native);
  assert.ok(native.length <= 1, "Use a scratch exporter with at most one peer session");
  return {
    ...await resources(fabricHome()),
    main: await schedstat(pid, pid),
    ...(native.length && { native: native[0], progress: await schedstat(native[0].tid, pid) }),
  };
}

async function profile(exportName, count) {
  const { client, self } = await discoverMembership();
  const target = (await client.providers()).find(peer => peer.id !== self.id);
  assert.ok(target, "The scratch fabric needs two members");
  const key = await providerIdentity();
  const helper = await rootRdmaHelper(nodeAssetBase);
  const native = await nativePeer();
  const addon = engine();
  assert.ok(helper && native);
  const methods = { read: Buffer.alloc(peerTimingBytes), echo: Buffer.alloc(peerTimingBytes) };
  const sessions = new PeerSessions({
    key, localLinks: declaredLinks(self), probe: probeTransports(helper, floorMiB),
    native: { start(...args) {
      const lane = native.start(...args);
      return Object.fromEntries(Object.getOwnPropertyNames(lane).map(name => {
        const method = lane[name];
        if (name === "invoke") return [name, (...call) => {
          if (call[0] === peerOperation.read) call[7] = methods.read;
          return method.apply(lane, call);
        }];
        return [name, typeof method === "function" ? method.bind(lane) : method];
      }));
    } },
    admit: async () => false,
    handle: async () => { throw new Error("Unexpected inbound request"); },
  });
  const signal = new AbortController().signal;
  let mount;
  try {
    const session = await sessions.connect(target, signal);
    const lane = session.native;
    assert.ok(lane, "Expected a native RoCEv2 lane");
    const name = parseExportName(exportName);
    const job = parseJobId(randomUUID());
    assert.ok(name.ok && job.ok);
    const expected = { export: name.value, job: job.value, mode: "ro" };
    const grant = await requestFileGrant(target, key, { ...expected, audience: key.id }, signal);
    mount = await openPeerMount(sessions, target, grant, expected, signal);
    const file = await mount.open("/source", { read: true, write: false, truncate: false, append: false });
    const pairs = [];
    async function timed(kind, offset) {
      const start = addon.now();
      const value = await (kind === "read" ? file.read(offset, mib)
        : lane.invoke(peerOperation.echo, 0, 0, 0n, mib, 25, undefined, methods.echo));
      const resumed = addon.now();
      assert.equal(value.length, mib);
      assert.equal(value[0], 0x53);
      assert.equal(value[mib - 1], 0x53);
      const ns = i => methods[kind].readBigUInt64LE(i * 8);
      const us = duration => Number(duration) / 1000;
      const [post, exchange, service, fileRead, verify, delivery, copy] = Array.from({ length: 7 }, (_, i) => ns(i));
      return {
        api: us(resumed - start),
        post: us(post),
        service: us(service),
        fileRead: us(fileRead),
        wireAndPoll: us(exchange - post - service),
        verify: us(verify),
        copy: us(copy),
        completionToJs: us(delivery + resumed - ns(10)),
        exporterVerify: us(ns(9)),
        wakes: Number(ns(7)),
        spinHit: Number(ns(8)),
      };
    }
    async function sample(i) {
      const offset = i % 2 * mib;
      if (i % 2) {
        const echo = await timed("echo", offset);
        return { echo, read: await timed("read", offset) };
      }
      const read = await timed("read", offset);
      return { read, echo: await timed("echo", offset) };
    }
    for (let i = 0; i < 1000; i++) await sample(i);
    console.log(JSON.stringify({ ready: true, link: session.link }));
    // The controller takes the exporter snapshot before releasing this barrier.
    const input = createInterface({ input: process.stdin });
    const barrier = input[Symbol.asyncIterator]();
    await barrier.next();
    const localBefore = await snapshot(fabricHome(), lane);
    for (let i = 0; i < count; i++) pairs.push(await sample(i));
    const localAfter = await snapshot(fabricHome(), lane);
    console.log(JSON.stringify({ localBefore, localAfter, pairs }));
    // Keep the lane alive until the controller takes the final exporter snapshot.
    await barrier.next();
    input.close();
    await file.close();
  } finally {
    await mount?.close();
    sessions.close();
  }
}

if (action === "exporter") console.log(JSON.stringify(await exporterSnapshot(Number(name))));
else if (action === "requester") await profile(name, Number(rawCount));
else throw new Error("Use exporter PID or requester EXPORT [SAMPLES]");
