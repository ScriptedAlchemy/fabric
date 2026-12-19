import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readLines } from "../src/index.ts";

test("readLines joins UTF-8 chunks, handles CRLF, and emits a final unterminated line", async () => {
  const bytes = new TextEncoder().encode("first\r\nπ\nlast");
  async function* chunks() {
    yield bytes.slice(0, 8);
    yield bytes.slice(8, 9);
    yield bytes.slice(9);
  }
  const lines: string[] = [];
  for await (const line of readLines(chunks())) lines.push(line);
  assert.deepEqual(lines, ["first", "π", "last"]);
});
