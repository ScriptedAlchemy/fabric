import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startBrowserUi } from "@fabric/cli/open";
import { unixSocketUnavailable } from "./support/unix-socket.ts";

async function page(t: test.TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-open-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "client"));
  await mkdir(join(directory, "web"));
  for (const file of ["client/index.html", "web/mf-manifest.json", "web/unkernel.wasm"]) await writeFile(join(directory, file), "");
  return directory;
}

test("the fabric open API answers only its page's origin with the session token", { skip: unixSocketUnavailable, timeout: 10_000 }, async t => {
  const directory = await page(t);
  const ui = await startBrowserUi(directory, { home: join(directory, "no-provider") });
  t.after(() => ui.close());
  assert.equal(ui.url.hostname, "127.0.0.1");
  const token = new URLSearchParams(ui.url.hash.slice(1)).get("session");
  assert.match(token ?? "", /^[\w-]{43}$/);
  const api = new URL("/api/providers", ui.url);
  const post = (headers: Record<string, string>) => fetch(api, { method: "POST", headers, body: "{}" });

  assert.equal((await post({ origin: ui.url.origin })).status, 401);
  assert.equal((await post({ origin: ui.url.origin, authorization: "Bearer wrong" })).status, 401);
  assert.equal((await post({ authorization: `Bearer ${token}` })).status, 403);
  assert.equal((await post({ authorization: `Bearer ${token}`, origin: "http://localhost:1" })).status, 403);
  const answered = await post({ authorization: `Bearer ${token}`, origin: ui.url.origin });
  assert.equal(answered.status, 200);
  const view = await answered.json();
  assert.equal(view.available, false);
  assert.match(view.reason, /No running Fabric provider/);
});

test("without a fabric home the page is the in-tab guest only", async t => {
  const directory = await page(t);
  const ui = await startBrowserUi(directory);
  t.after(() => ui.close());
  assert.equal(ui.url.hash, "");
  const response = await fetch(new URL("/api/providers", ui.url), { method: "POST", headers: { origin: ui.url.origin } });
  assert.equal(response.status, 404);
});
