import "./private-home.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const agent = Buffer.from("\x7fELF span agent");
const base = "http://remote.invalid/node/";

// Serves span/manifest.json and the agent the way the asset server does, and records each request.
function serveAssets(t, { sha256 = createHash("sha256").update(agent).digest("hex"), shimSha256 = createHash("sha256").update(Buffer.from("stub")).digest("hex"), startSha256 = createHash("sha256").update(Buffer.from("start")).digest("hex"), manifestReady = Promise.resolve() } = {}) {
  const requests = [];
  Reflect.set(globalThis, "__webpack_public_path__", base);
  t.after(() => Reflect.deleteProperty(globalThis, "__webpack_public_path__"));
  t.mock.method(globalThis, "fetch", async (url, { signal } = {}) => {
    const path = new URL(url).pathname;
    requests.push(path);
    if (path === "/span/manifest.json") {
      await new Promise((resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        manifestReady.then(resolve);
      });
      return Response.json({ "linux-arm64": {
        "fabric-span": { file: "linux-arm64/fabric-span", sha256 },
        "span-stub": { file: "linux-arm64/span-stub", sha256: shimSha256 },
        "span-start": { file: "linux-arm64/span-start", sha256: startSha256 },
      } });
    }
    if (path === "/span/linux-arm64/fabric-span") return new Response(agent);
    if (path === "/span/linux-arm64/span-stub") return new Response("stub");
    if (path === "/span/linux-arm64/span-start") return new Response("start");
    return new Response(null, { status: 404 });
  });
  return requests;
}

async function emptyHome(t) {
  const home = await mkdtemp(join(tmpdir(), "fabric-span-expose-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

// Each test imports its own instance, so the agent one loads is not cached for the next.
const expose = name => import(`../packages/cli/src/exposes/span.ts?${name}`);

test("one caller's abort does not fail another caller's open that shares its agent download", async t => {
  const manifest = Promise.withResolvers();
  const requests = serveAssets(t, { manifestReady: manifest.promise });
  const home = await emptyHome(t);
  const { openSpan } = await expose("shared");
  const abort = new AbortController();
  const first = openSpan({ home, signal: abort.signal });
  const second = openSpan({ home });
  abort.abort(new Error("first caller stopped"));
  await assert.rejects(first, /first caller stopped/);
  manifest.resolve();
  // The second open gets past the agent and stops only because no provider runs in its empty home.
  await assert.rejects(second, /No running Fabric provider/);
  assert.deepEqual(requests, ["/span/manifest.json", "/span/linux-arm64/span-stub", "/span/linux-arm64/span-start", "/span/linux-arm64/fabric-span"]);
});

test("an agent that does not match its manifest is refused before any member is submitted", async t => {
  const requests = serveAssets(t, { sha256: "0".repeat(64) });
  const { openSpan } = await expose("corrupt");
  await assert.rejects(openSpan({ home: await emptyHome(t) }), /The remote's span agent does not match its manifest/);
  assert.deepEqual(requests, ["/span/manifest.json", "/span/linux-arm64/span-stub", "/span/linux-arm64/span-start", "/span/linux-arm64/fabric-span"]);
});
