import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const agent = Buffer.from("\x7fELF span agent");
const base = "http://remote.invalid/node/";

// Serves span/manifest.json and the agent the way the asset server does, and records each request.
function serveAssets(t, { sha256 = createHash("sha256").update(agent).digest("hex")} = {}) {
  const requests = [];
  Reflect.set(globalThis, "__webpack_public_path__", base);
  t.after(() => Reflect.deleteProperty(globalThis, "__webpack_public_path__"));
  t.mock.method(globalThis, "fetch", async url => {
    const path = new URL(url).pathname;
    requests.push(path);
    if (path === "/span/manifest.json") {
      return Response.json({ "linux-arm64": { "fabric-span": { file: "linux-arm64/fabric-span", sha256 } } });
    }
    if (path === "/span/linux-arm64/fabric-span") return new Response(agent);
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

test("an agent that does not match its manifest is refused before any member is submitted", async t => {
  const requests = serveAssets(t, { sha256: "0".repeat(64) });
  const { openSpan } = await expose("corrupt");
  await assert.rejects(openSpan({ home: await emptyHome(t) }), /The remote's span agent does not match its manifest/);
  assert.deepEqual(requests, ["/span/manifest.json", "/span/linux-arm64/fabric-span"]);
});
