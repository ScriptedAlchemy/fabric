import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import test from "node:test";
import { readFileGrantBody } from "../src/file-exports.ts";

function request(chunks: string[], length?: number) {
  const stream = Readable.from(chunks.map(chunk => Buffer.from(chunk))) as IncomingMessage;
  stream.headers = length === undefined ? {} : { "content-length": String(length) };
  return stream;
}

test("file grant bodies accept the exact bound with or without a declared length", async () => {
  for (const length of [undefined, 3]) {
    assert.equal((await readFileGrantBody(request(["a", "bc"], length), 3)).toString(), "abc");
  }
});

test("a declared file grant body above the bound is refused before its stream is read", async t => {
  const body = request([], 4);
  t.after(() => body.destroy());
  t.mock.method(body, "iterator", () => { assert.fail("the declared body must be refused before reading"); });
  await assert.rejects(readFileGrantBody(body, 3), { status: 413 });
  assert.equal(body.destroyed, false, "the route must still be able to send a response");
});

test("chunked file grant bodies are stopped at the bound without destroying the response socket", async t => {
  const body = request(["ab", "cd"]);
  t.after(() => body.destroy());
  await assert.rejects(readFileGrantBody(body, 3), { status: 413 });
  assert.equal(body.destroyed, false);
});
