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
function serveAssets(t, { sha256 = createHash("sha256").update(agent).digest("hex"), shimSha256 = createHash("sha256").update(Buffer.from("stub")).digest("hex"), startSha256 = createHash("sha256").update(Buffer.from("start")).digest("hex"), manifestReady = Promise.resolve(), platforms = ["linux-arm64", "linux-amd64"] } = {}) {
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
      return Response.json(Object.fromEntries(platforms.map(platform => [platform, {
        "fabric-span": { file: `${platform}/fabric-span`, sha256 },
        "span-stub": { file: `${platform}/span-stub`, sha256: shimSha256 },
        "span-start": { file: `${platform}/span-start`, sha256: startSha256 },
      }])));
    }
    const [, name] = /^\/span\/linux-(?:arm64|amd64)\/(.+)$/.exec(path) ?? [];
    if (name === "fabric-span") return new Response(agent);
    if (name === "span-stub") return new Response("stub");
    if (name === "span-start") return new Response("start");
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

test("a linux/amd64 span loads only the AMD64 agent and refuses a remote built without it", async t => {
  const requests = serveAssets(t);
  const { openSpan } = await expose("amd64");
  await assert.rejects(openSpan({ home: await emptyHome(t), root: "/missing.tar", platform: "linux/amd64" }), /No running Fabric provider/);
  // On Linux ARM64 a span with a root also asks whether this host can send it over RoCEv2.
  assert.deepEqual(requests.filter(path => path.startsWith("/span/")),
    ["/span/manifest.json", "/span/linux-amd64/span-stub", "/span/linux-amd64/span-start", "/span/linux-amd64/fabric-span"]);
});

test("a remote without an AMD64 agent refuses a linux/amd64 span by name", async t => {
  serveAssets(t, { platforms: ["linux-arm64"] });
  const { openSpan } = await expose("arm-only");
  await assert.rejects(openSpan({ home: await emptyHome(t), root: "/missing.tar", platform: "linux/amd64" }), /names no valid linux-amd64 span-stub asset/);
});
