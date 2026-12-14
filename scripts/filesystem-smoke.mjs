import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { access, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { createFilesystemServer } from "@fabric/provider/filesystem-provider";
import { bootNodeMachine, loadNodeRemote } from "@fabric/client/node";
import { filesystemBytesType, filesystemWriteHeader } from "@fabric/contract";
import { serve } from "@fabric/provider/serve";
import { fabricHome } from "@fabric/provider/provider-identity";
import { stagingDirectory } from "../packages/cli/src/staging.ts";

const runNative = promisify(execFile);

async function mountBrowser(page, manifest, origin, token) {
  await page.evaluate(async ({ manifest, origin, token }) => {
    if (!globalThis.crossOriginIsolated) throw new Error("The browser guest needs cross-origin isolation");
    const response = await fetch(manifest);
    if (!response.ok) throw new Error(`Browser manifest returned HTTP ${response.status}`);
    const { metaData } = await response.json();
    const { name, path, type } = metaData.remoteEntry;
    if (type !== "module") throw new Error(`Expected a module container, found ${type}`);
    const container = await import(new URL(`${path ? `${path}/` : ""}${name}`, manifest).href);
    await container.init({});
    const { boot } = (await container.get("./machine"))();
    const { openFilesystem } = (await container.get("./filesystem"))();
    globalThis.smokeGuest = await boot({ cpus: 1, memoryMiB: 128 });
    await globalThis.smokeGuest.mount("/work", openFilesystem(origin, { token }));
  }, { manifest, origin, token });
}

async function checkedExec(exec, command) {
  const result = await exec;
  assert.equal(result.exitCode, 0, `${command}\n${result.stderr}`);
  return result.stdout;
}

async function checkOpenFileObservesWrite(guest, root, readSizes) {
  const path = join(root, "live");
  const fileBytes = 4 * 1024 * 1024;
  const blockBytes = 1024 * 1024;
  const previous = Buffer.alloc(fileBytes, 0x11);
  const updated = Buffer.alloc(fileBytes, 0x22);
  const digest = bytes => createHash("sha256").update(bytes).digest("hex");
  const timestamp = 1_700_000_000;
  await writeFile(path, previous);
  await utimes(path, timestamp, timestamp);
  const { mtimeNs } = await stat(path, { bigint: true });
  const command = `exec 3</work/live
sha256sum /work/live
read -r go
dd bs=${blockBytes} count=1 <&3 2>/dev/null | sha256sum
dd if=/work/live bs=${blockBytes} count=1 2>/dev/null | sha256sum`;
  readSizes.length = 0;
  await using process = await guest.spawn("sh", ["-ec", command], { pty: false, signal: AbortSignal.timeout(15_000) });
  const output = createInterface({ input: Readable.fromWeb(process.stdout) })[Symbol.asyncIterator]();
  const stderr = new Response(process.stderr).text();
  assert.equal((await output.next()).value?.split(" ")[0], digest(previous));
  const readahead = readSizes.splice(0);
  assert.ok(readahead.some(bytes => bytes >= 512 * 1024), `64 KiB application reads should use the 9p readahead window: ${readahead}`);
  assert.ok(readahead.length < fileBytes / 65536, "readahead must reduce the number of export requests");
  await writeFile(path, updated);
  await utimes(path, timestamp, timestamp);
  const changed = performance.now();
  assert.equal((await stat(path, { bigint: true })).mtimeNs, mtimeNs);
  await delay(1_100);
  const input = process.stdin.getWriter();
  await input.write("go\n");
  await input.close();
  const expected = digest(updated.subarray(0, blockBytes));
  assert.equal((await output.next()).value?.split(" ")[0], expected, "the open descriptor must return only new pages");
  assert.ok(performance.now() - changed <= 1_500, "the open descriptor must observe the write within 1.5 seconds");
  assert.equal((await output.next()).value?.split(" ")[0], expected, "the new descriptor must return only new pages");
  assert.ok(performance.now() - changed <= 1_500, "the new descriptor must observe the write within 1.5 seconds");
  assert.equal((await output.next()).done, true);
  await process.ended;
  assert.equal(process.exitCode, 0, await stderr);
}

export async function checkSharedFilesystem(dist, { nodeOnly = false } = {}) {
  const root = await mkdtemp(join(await stagingDirectory(fabricHome(), "filesystem-smoke"), "root-"));
  const token = randomBytes(32).toString("hex");
  let hosting, storage, browser, page, node;
  try {
    hosting = await serve(dist);
    storage = await createFilesystemServer({ root, token, allowOrigins: [hosting.origin] });
    const writeSizes = [];
    const readSizes = [];
    storage.prependListener("request", (request, response) => {
      if (request.headers[filesystemWriteHeader]) writeSizes.push(Number(request.headers["content-length"]));
      if (request.headers.accept === filesystemBytesType) response.once("finish", () => {
        readSizes.push(Number(response.getHeader("content-length")));
      });
    });
    storage.listen(0, "127.0.0.1");
    await once(storage, "listening");
    const origin = `http://127.0.0.1:${storage.address().port}`;

    const blockBytes = 512 * 1024;
    const payload = randomBytes(2 * blockBytes);
    const checksum = createHash("sha256").update(payload).digest("hex");
    await writeFile(join(root, "payload"), payload);

    const nodeManifest = new URL("/node/mf-manifest.json", hosting.origin);
    const { openFilesystem } = await loadNodeRemote(nodeManifest, "filesystem");
    node = await bootNodeMachine(nodeManifest, { cpus: 1, memoryMiB: 128 });
    await node.mount("/work", openFilesystem(origin, { token }));
    const nodeExec = command => checkedExec(node.exec("sh", ["-ec", command], {
      signal: AbortSignal.timeout(15_000),
    }), command);

    assert.equal((await nodeExec("sha256sum /work/payload")).split(" ")[0], checksum);
    const writeBlock = "dd if=/work/payload of=/work/block bs=512K count=1 iflag=direct 2>/dev/null";
    readSizes.length = 0;
    await nodeExec(writeBlock);
    assert.deepEqual(readSizes.splice(0), [blockBytes]);
    assert.deepEqual(writeSizes.splice(0), [blockBytes]);
    const block = join(root, "block");
    assert.deepEqual(await readFile(block), payload.subarray(0, blockBytes));
    await checkOpenFileObservesWrite(node, root, readSizes);
    await nodeExec("echo node-guest > /work/from-node");
    assert.equal((await runNative("cat", [join(root, "from-node")])).stdout, "node-guest\n");

    const shared = join(root, "shared");
    let browserExec;
    if (!nodeOnly) {
      browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
      page = await browser.newPage();
      await page.goto(hosting.origin);
      await mountBrowser(page, `${hosting.origin}/web/mf-manifest.json`, origin, token);
      browserExec = command => checkedExec(page.evaluate(command =>
        globalThis.smokeGuest.exec("sh", ["-ec", command], { signal: AbortSignal.timeout(15_000) }), command), command);

      assert.equal((await browserExec("sha256sum /work/payload")).split(" ")[0], checksum);
      writeSizes.length = readSizes.length = 0;
      await browserExec(writeBlock);
      assert.deepEqual(readSizes.splice(0), [blockBytes]);
      assert.deepEqual(writeSizes.splice(0), [blockBytes]);
      assert.deepEqual(await readFile(block), payload.subarray(0, blockBytes));
      assert.equal(await browserExec("cat /work/from-node"), "node-guest\n");
      await browserExec("mv /work/from-node /work/shared && echo peer-guest >> /work/shared");
    } else {
      await runNative("sh", ["-ec", 'mv "$1" "$2" && echo peer-guest >> "$2"', "sh", join(root, "from-node"), shared]);
    }

    await assert.rejects(access(join(root, "from-node")), { code: "ENOENT" });
    const previous = "node-guest\npeer-guest\n";
    assert.equal((await runNative("cat", [shared])).stdout, previous);
    assert.equal(await nodeExec("cat /work/shared"), previous);
    const updated = "host-hello\npeer-guest\n";
    await runNative("sh", ["-ec", 'printf "%s" "$1" > "$2"', "sh", updated, shared]);
    await delay(1_100);
    assert.equal(await nodeExec("cat /work/shared"), updated);
    if (browserExec) assert.equal(await browserExec("cat /work/shared"), updated);

    await Promise.all([
      runNative("sh", ["-ec", 'cd "$1" && mkdir host-tree && cp payload host-tree/output', "sh", root]),
      nodeExec("cd /work && mkdir node-tree && cp payload node-tree/output"),
      browserExec?.("cd /work && mkdir browser-tree && cp payload browser-tree/output"),
    ]);
    assert.equal((await nodeExec("sha256sum /work/host-tree/output")).split(" ")[0], checksum);
    await runNative("cmp", [join(root, "payload"), join(root, "node-tree/output")]);
    if (browserExec) {
      assert.equal((await browserExec("sha256sum /work/node-tree/output")).split(" ")[0], checksum);
      await runNative("cmp", [join(root, "payload"), join(root, "browser-tree/output")]);
    }
    console.log(`Fabric filesystem: native host and ${page ? "Node and Chromium guests" : "Node guest"} verified shared reads, writes, rename and concurrent workspace outputs`);
  } finally {
    await Promise.allSettled([node?.stop(), page?.evaluate(() => globalThis.smokeGuest?.stop())]);
    await Promise.allSettled([browser?.close(), storage?.[Symbol.asyncDispose](), hosting?.close()]);
    await rm(root, { recursive: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const { federationDirectory } = await import("./federation-inputs.mjs");
  await checkSharedFilesystem(args.find(arg => arg !== "--node-only") ?? federationDirectory, {
    nodeOnly: args.includes("--node-only"),
  });
}
