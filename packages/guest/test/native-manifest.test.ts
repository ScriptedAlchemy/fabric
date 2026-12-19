import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { hostKey, resolveNative } from "../src/native.ts";

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "native-manifest-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bytes = Buffer.from("native artifact fixture");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const requests: string[] = [];
  let entry: unknown;
  const server = createServer((request, response) => {
    requests.push(request.url ?? "");
    response.end(request.url === "/native/manifest.json"
      ? JSON.stringify({ [hostKey()]: { tool: entry } }) : bytes);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server[Symbol.asyncDispose]());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { directory, bytes, sha256, requests, setEntry(value: unknown) { entry = value; },
    base: new URL(`http://127.0.0.1:${address.port}/`), cache: join(directory, "cache") };
}

test("invalid native manifest paths fail before creating cache directories or fetching artifacts", async t => {
  const f = await fixture(t);
  const invalid = [
    { file: "tool", sha256: "../outside" },
    { file: "tool" },
    ...["", ".", "..", "../outside", "../../outside", "/outside", "nested/tool", "nested\\tool", "tool\0"].map(file => ({ file, sha256: f.sha256 })),
  ];
  for (const entry of invalid) {
    f.setEntry(entry);
    await assert.rejects(resolveNative("tool", f), /Invalid native manifest entry for tool/);
  }
  assert.ok(f.requests.every(path => path === "/native/manifest.json"));
  await assert.rejects(stat(f.cache), { code: "ENOENT" });
  await assert.rejects(stat(join(f.directory, "outside")), { code: "ENOENT" });
});

test("native filenames remain literal through HTTP caching and file URL resolution", async t => {
  const f = await fixture(t);
  const file = "tool #1%?.node";
  f.setEntry({ file, sha256: f.sha256 });
  const { path } = await resolveNative("tool", f);
  assert.equal(path, join(f.cache, f.sha256, file));
  assert.deepEqual(await readFile(path), f.bytes);
  assert.ok(f.requests.includes(`/native/${hostKey()}/${encodeURIComponent(file)}`));
  assert.equal((await resolveNative("tool", f)).path, path);
  assert.equal(f.requests.filter(path => path !== "/native/manifest.json").length, 1);

  await mkdir(join(f.directory, "native", hostKey()), { recursive: true });
  await writeFile(join(f.directory, "native", hostKey(), file), f.bytes);
  await writeFile(join(f.directory, "native/manifest.json"), JSON.stringify({ [hostKey()]: { tool: { file, sha256: f.sha256 } } }));
  assert.equal((await resolveNative("tool", { base: pathToFileURL(f.directory + "/") })).path,
    join(f.directory, "native", hostKey(), file));
});
