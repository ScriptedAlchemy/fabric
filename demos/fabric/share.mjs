import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { bootNodeMachine } from "@fabric/client/node";
import { parseJob } from "@fabric/contract";
import { serve } from "@fabric/provider/serve";
import { createMountFixture } from "../../packages/bench/src/mount-fixture.ts";
import { mountJobShare, parseMountArgument, runShareCommand } from "../../packages/cli/src/share.ts";

const native = promisify(execFile);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const shell = command => ["sh", ["-ec", command], { signal: AbortSignal.timeout(15_000) }];

async function browserMount(page, manifest, grant, expected, sessionHeaders) {
  await page.evaluate(async ({ manifest, grant, expected, sessionHeaders }) => {
    if (!globalThis.crossOriginIsolated) throw new Error("The browser guest needs COOP and COEP headers");
    const response = await fetch(manifest);
    if (!response.ok) throw new Error(`Browser manifest returned HTTP ${response.status}`);
    const { metaData: { remoteEntry } } = await response.json();
    if (remoteEntry.type !== "module") throw new Error("The browser manifest must expose a module container");
    const container = await import(new URL(`${remoteEntry.path ? `${remoteEntry.path}/` : ""}${remoteEntry.name}`, manifest).href);
    await container.init({});
    const { boot } = (await container.get("./machine"))();
    const { openSharedFilesystem } = (await container.get("./filesystem"))();
    globalThis.shareGuest = await boot({ cpus: 1, memoryMiB: 128 });
    const jobFetch = (url, init) => fetch(url, { ...init, headers: { ...init.headers, ...sessionHeaders } });
    await globalThis.shareGuest.mount("/work", openSharedFilesystem(grant, { ...expected, fetch: jobFetch }));
  }, { manifest, grant, expected, sessionHeaders });
}

async function checked(result) {
  const { stdout, stderr, exitCode } = await result;
  assert.equal(exitCode, 0, stderr);
  return stdout;
}

const root = await mkdtemp(join(tmpdir(), "fabric-share-demo-"));
let hosting, share, nodeSession, browserSession, node, browser, page;
try {
  const payload = randomBytes(256 * 1024);
  const digest = hash(payload);
  await writeFile(join(root, "input"), payload);
  hosting = await serve(process.env.UNKERNEL_BUILD_DIR ?? "dist");
  const fixture = createMountFixture([hosting.origin]);
  share = await runShareCommand([root, "--as", "fixtures"], fixture.options);
  nodeSession = fixture.session();
  browserSession = fixture.session();
  const approve = session => share.approve({ ...session.identity, mode: "rw", expiresAt: Date.now() + 120_000 });
  const nodeGrant = approve(nodeSession);
  const browserGrant = approve(browserSession);
  const mounts = [parseMountArgument(`${share.name}:/work:rw`), parseMountArgument(`${share.name}:/readonly:ro`)];
  const expected = session => ({ export: share.name, exporter: share.exporter, job: session.identity.job, mode: "rw", url: share.url });
  const job = parseJob({ isolation: "guest", where: { kind: "here" }, backend: "wasm", command: "sh", mounts });
  if (!job.ok) throw new Error(job.error.message);
  const [mount, readOnly] = job.value.mounts;
  const manifest = new URL("/node/mf-manifest.json", hosting.origin);
  const boot = () => bootNodeMachine(manifest, { cpus: 1, memoryMiB: 128 });
  const mountNode = () => mountJobShare(job.value, node, mount, nodeGrant, { ...expected(nodeSession), fetch: nodeSession.fetch });
  const nodeExec = command => checked(node.exec(...shell(command)));

  node = await boot();
  await mountNode();
  assert.equal((await nodeExec("sha256sum /work/input")).split(" ")[0], digest);
  await nodeExec("printf 'node\n' > /work/from-node");
  assert.equal((await native("cat", [join(root, "from-node")])).stdout, "node\n");

  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
  page = await browser.newPage();
  await page.goto(hosting.origin);
  await browserMount(page, `${hosting.origin}/web/mf-manifest.json`, browserGrant, expected(browserSession), browserSession.headers);
  const browserExec = command => checked(page.evaluate(command =>
    globalThis.shareGuest.exec("sh", ["-ec", command], { signal: AbortSignal.timeout(15_000) }), command));
  assert.equal((await browserExec("sha256sum /work/input")).split(" ")[0], digest);
  assert.equal(await browserExec("cat /work/from-node"), "node\n");
  await browserExec("mv /work/from-node /work/shared && printf 'chromium\n' >> /work/shared");
  await assert.rejects(access(join(root, "from-node")), { code: "ENOENT" });
  assert.equal((await native("cat", [join(root, "shared")])).stdout, "node\nchromium\n");

  await node.stop();
  node = await boot();
  await mountNode();
  assert.equal(await nodeExec("cat /work/shared"), "node\nchromium\n");
  await nodeExec("printf 'node reconnected\n' >> /work/shared");
  assert.equal(await browserExec("cat /work/shared"), "node\nchromium\nnode reconnected\n");
  const roGrant = share.approve({ ...nodeSession.identity, mode: "ro", expiresAt: Date.now() + 120_000 });
  await mountJobShare(job.value, node, readOnly, roGrant, { ...expected(nodeSession), fetch: nodeSession.fetch });
  assert.equal(await nodeExec("cat /readonly/shared"), "node\nchromium\nnode reconnected\n");
  const denied = await node.exec(...shell("printf denied > /readonly/shared"));
  assert.notEqual(denied.exitCode, 0);
  assert.equal((await native("cat", [join(root, "shared")])).stdout, "node\nchromium\nnode reconnected\n");
  console.log(`Share verified through Node, Chromium and native cat. Input SHA-256 ${digest}. Rename, sequential append, fresh remount and read-only write denial passed.`);
} finally {
  await Promise.allSettled([node?.stop(), page?.evaluate(() => globalThis.shareGuest?.stop())]);
  nodeSession?.[Symbol.dispose]();
  browserSession?.[Symbol.dispose]();
  await Promise.allSettled([browser?.close(), share?.[Symbol.asyncDispose](), hosting?.close()]);
  await rm(root, { recursive: true });
}
