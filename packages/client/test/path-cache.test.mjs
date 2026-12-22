import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mountPathCacheMs } from "@fabric/contract/peer";
import { createPathCache, OwnerRefusal } from "../src/path-cache.ts";

const directory = { type: "dir" };

test("an entry expires by its request time, and an answer that crosses a recall is not remembered", async () => {
  let now = 0, asked = 0, reply = Promise.resolve(directory);
  const cache = createPathCache(() => { asked++; return reply; }, () => now);
  const slow = Promise.withResolvers();
  reply = slow.promise;
  const first = cache.run("getattr", ["/a"]);
  now = mountPathCacheMs - 1;
  slow.resolve(directory);
  await first;
  await cache.run("getattr", ["/a"]);
  assert.equal(asked, 1);
  now = mountPathCacheMs;
  const crossing = Promise.withResolvers();
  reply = crossing.promise;
  const second = cache.run("getattr", ["/a"]);
  cache.recall();
  crossing.resolve(directory);
  await second;
  await cache.run("getattr", ["/a"]);
  assert.equal(asked, 3);
});

test("a refused change keeps the cache, and one without an answer ends it", async () => {
  let asked = 0, failure = new OwnerRefusal("EEXIST", "exists");
  const cache = createPathCache(async op => {
    if (op === "mkdir") throw failure;
    asked++;
    return directory;
  });
  const twice = async () => {
    asked = 0;
    await cache.run("getattr", ["/a"]);
    await cache.run("getattr", ["/a"]);
    return asked;
  };
  await assert.rejects(cache.run("mkdir", ["/x", 0o755]), { code: "EEXIST" });
  assert.equal(await twice(), 1);
  failure = new Error("timed out");
  await assert.rejects(cache.run("mkdir", ["/x", 0o755]), /timed out/);
  assert.equal(await twice(), 2);
});

test("a walk past remembered directories asks only for the rest and still fails on lost access", async () => {
  const calls = [];
  let failure = new OwnerRefusal("ENOENT", "missing");
  const cache = createPathCache(async (op, args) => {
    calls.push([op, ...args]);
    if (args[0] === "/a" && op === "walk") throw failure;
    return [directory];
  });
  await cache.run("walk", ["/", ["a"]]);
  assert.deepEqual(await cache.run("walk", ["/", ["a", "b"]]), [directory]);
  assert.deepEqual(calls.at(-1), ["walk", "/a", ["b"]]);
  failure = new OwnerRefusal("EACCES", "withdrawn");
  await assert.rejects(cache.run("walk", ["/", ["a", "c"]]), { code: "EACCES" });
});
