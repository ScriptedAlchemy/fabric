import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFabric } from "@fabric/cli/sdk";
import { loadNodeRemote } from "@fabric/client/node";
import { test } from "@rstest/core";
import { startLoopbackFleet } from "../../../packages/cli/src/loopback-fleet.ts";
import { unixSocketUnavailable } from "../../../packages/cli/test/support/unix-socket.ts";
import { skipReason } from "../capability-test.ts";
import { kernelMissing, remoteBuild } from "./build.ts";

test.skipIf(Boolean(kernelMissing))("SDK sessions load their selected HTTP remote and verify all its Span binaries before enrollment", skipReason(kernelMissing), async t => {
  const build = remoteBuild();
  const home = await mkdtemp(join(tmpdir(), "fabric-sdk-remote-"));
  t.onTestFinished(() => rm(home, { recursive: true, force: true }));
  const sdk = createFabric({ home, manifestUrl: build.http });
  t.onTestFinished(() => sdk.close());
  await assert.rejects(sdk.session(), /No running Fabric provider/);
  const requests = await build.requests();
  for (const file of ["/node/mf-manifest.json", "/span/manifest.json", "/span/linux-arm64/fabric-span", "/span/linux-arm64/span-start", "/span/linux-arm64/span-stub"]) {
    assert.ok(requests.includes(file), `The selected HTTP remote did not serve ${file}.`);
  }
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, build.http);
      const result = await fetch(url);
      const bytes = Buffer.from(await result.arrayBuffer());
      if (url.pathname === "/span/linux-arm64/span-stub") bytes[0] ^= 1;
      response.writeHead(result.status, { "Content-Type": result.headers.get("Content-Type") || "application/octet-stream" }).end(bytes);
    } catch (error) { response.writeHead(500).end(String(error)); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.onTestFinished(() => new Promise(resolve => server.close(resolve)));
  const altered = new URL(build.http);
  altered.port = String(server.address().port);
  const changed = createFabric({ home, manifestUrl: altered });
  t.onTestFinished(() => changed.close());
  await assert.rejects(changed.session(), /Span stub does not match its manifest/);
  const direct = await loadNodeRemote(altered, "span");
  await assert.rejects(direct.openSpan({ home }), /Span stub does not match its manifest/);
});

const sessionUnavailable = kernelMissing || unixSocketUnavailable;
test.skipIf(Boolean(sessionUnavailable))("SDK reuses a federated guest session and disposes its enrolled member", skipReason(sessionUnavailable), async t => {
  const build = remoteBuild();
  const folder = await mkdtemp(join(tmpdir(), "fabric-sdk-enrolled-"));
  const savedBuild = process.env.UNKERNEL_BUILD_DIR, savedHome = process.env.FABRIC_HOME;
  process.env.UNKERNEL_BUILD_DIR = build.path;
  process.env.FABRIC_HOME = folder;
  let fleet;
  try {
    fleet = await startLoopbackFleet(new AbortController().signal, ["--max-jobs", "1"]);
    const sdk = createFabric({ home: fleet.home, manifestUrl: build.http });
    try {
      const session = await sdk.session({ backend: "wasm", cpus: 1, memoryMiB: 256 });
      const first = await session.run("sh", ["-c", "cat /proc/sys/kernel/random/boot_id; echo hello > /tmp/fabric-sdk-marker"]);
      assert.equal(first.exitCode, 0, first.error);
      const again = await session.run("sh", ["-c", "cat /proc/sys/kernel/random/boot_id; cat /tmp/fabric-sdk-marker"]);
      assert.equal(again.exitCode, 0, again.error);
      assert.equal(again.stdout, first.stdout + "hello\n");
      const ready = Promise.withResolvers();
      const running = session.run("sh", ["-c", "printf ready; exec sleep 120"], { onStdout() { ready.resolve(); } });
      await Promise.race([ready.promise, running.then(() => { throw new Error("The guest exited before cancellation."); })]);
      const cancelled = assert.rejects(running, /Fabric client closed/);
      await sdk.close();
      await cancelled;
      await assert.rejects(session.run("true"));
      const { machines } = await sdk.status();
      assert.equal(machines[0].freeSlots, 1);
    } finally { await sdk.close(); }
  } finally {
    await fleet?.[Symbol.asyncDispose]();
    if (savedBuild === undefined) delete process.env.UNKERNEL_BUILD_DIR; else process.env.UNKERNEL_BUILD_DIR = savedBuild;
    if (savedHome === undefined) delete process.env.FABRIC_HOME; else process.env.FABRIC_HOME = savedHome;
    await rm(folder, { recursive: true, force: true });
  }
});
