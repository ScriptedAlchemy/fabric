import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fleetAdmission } from "../src/fleet-admission.ts";

function select(queue, memoryMiB, offers, remaining = () => 60_000) {
  const targets = Object.keys(offers);
  const fits = (target, request) => request.memoryMiB <= offers[target];
  return queue.select({ memoryMiB }, targets, fits, blocked => {
    const id = targets.find(target => !blocked.has(target) && fits(target, { memoryMiB }));
    if (id) return { view: { capabilities: { id } } };
  }, remaining);
}

async function projects(t) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-turns-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const home = join(directory, "state");
  const [a, b, c] = ["a", "b", "c"].map(name => join(directory, name));
  await Promise.all([mkdir(a), mkdir(b), mkdir(c)]);
  return { directory, home, a, b, c };
}

async function childQueue(t, home, project) {
  const module = new URL("../src/fleet-admission.ts", import.meta.url).href;
  const script = `
    import { fleetAdmission } from ${JSON.stringify(module)};
    const select = ${select.toString()};
    const queue = await fleetAdmission(...process.argv.slice(1));
    let current;
    process.on("message", async ({ offers, admitted, close }) => {
      if (close) {
        await queue[Symbol.asyncDispose]();
        process.disconnect();
      } else if (offers) {
        current = select(queue, 64, offers);
        process.send(current?.placement.view.capabilities.id ?? false);
      } else {
        await current.release(admitted);
        process.send(true);
      }
    });
    process.send("ready");`;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", script, home, project],
    { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.connected) child.send({ close: true });
    await exited;
  });
  function message() {
    return Promise.race([once(child, "message").then(([reply]) => reply), exited.then(result => assert.fail(`Queue process exited: ${result}`))]);
  }
  assert.equal(await message(), "ready");
  return {
    async ask(request) {
      const received = message();
      child.send(request);
      return await received;
    },
    async crash() {
      child.kill("SIGKILL");
      assert.deepEqual(await exited, [null, "SIGKILL"]);
    },
  };
}

test("a flood of older submissions yields to a project waiting in a separate CLI process", async t => {
  const { directory, home, a, b, c } = await projects(t);
  const alias = join(directory, "a-alias");
  await symlink(a, alias);
  await using first = await fleetAdmission(home, a);
  await using later = await fleetAdmission(home, alias);
  await using flood = await fleetAdmission(home, a);
  await using third = await fleetAdmission(home, c);
  const other = await childQueue(t, home, b);
  const free = { host: 64 };
  const full = { host: 0 };

  await select(first, 64, free).release(true);
  assert.equal(select(later, 64, full), undefined);
  assert.equal(select(flood, 64, full), undefined);
  assert.equal(await other.ask({ offers: full }), false);
  assert.equal(select(third, 64, full), undefined);

  assert.equal(select(later, 64, free), undefined);
  assert.equal(select(flood, 64, free), undefined);
  assert.equal(await other.ask({ offers: free }), "host");
  assert.equal(select(third, 64, free), undefined);
  await other.ask({ admitted: true });
  assert.equal(select(later, 64, free), undefined);
  await select(third, 64, free).release(true);
  assert.equal(select(flood, 64, free), undefined);
  await select(later, 64, free).release(true);
  await select(flood, 64, free).release(true);
});

test("turns skip incompatible offers and a claim against a different provider", async t => {
  const { home, a, b } = await projects(t);
  await using large = await fleetAdmission(home, a);
  await using small = await fleetAdmission(home, b);
  assert.equal(select(large, 128, { first: 64 }), undefined);
  await select(small, 64, { first: 64 }).release(true);

  const largeTurn = select(large, 128, { first: 128 });
  const otherTurn = select(small, 64, { first: 128, second: 64 });
  assert.equal(otherTurn.placement.view.capabilities.id, "second");
  await otherTurn.release(true);
  await select(small, 64, { first: 64 }).release(true);
  await largeTurn.release(true);
});

test("a killed process leaves no admission claim and expiry leaves no submission", async t => {
  const { home, a, b } = await projects(t);
  const other = await childQueue(t, home, a);
  await using live = await fleetAdmission(home, b);
  const free = { host: 64 };
  assert.equal(await other.ask({ offers: free }), "host");
  assert.equal(select(live, 64, free), undefined);
  await other.crash();
  assert.equal(select(live, 64, free, () => 0), undefined);
  await select(live, 64, free).release(true);
});

test("a job that renews late keeps its place, holds nobody back meanwhile, and leaves with its process", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { home, a } = await projects(t);
  const dead = await childQueue(t, home, a);
  await using early = await fleetAdmission(home, a);
  await using later = await fleetAdmission(home, a);
  const [free, full] = [{ host: 64 }, { host: 0 }];
  assert.equal(await dead.ask({ offers: full }), false);
  assert.equal(select(early, 64, full), undefined);
  assert.equal(select(later, 64, full), undefined);
  await dead.crash();

  t.mock.timers.tick(60_000);
  // Nobody renewed for a minute. The later job may go first now, but gives the turn back.
  await select(later, 64, free).release(false);
  using db = new DatabaseSync(join(home, "fleet-admission.sqlite"), { readOnly: true });
  assert.equal(db.prepare("SELECT count(*) AS rows FROM waiting").get().rows, 1, "only the live late job stays");
  assert.equal(select(later, 64, full), undefined);
  assert.equal(select(early, 64, full), undefined);
  assert.equal(select(later, 64, free), undefined, "the earlier job is still ahead");
  await select(early, 64, free).release(true);
  await select(later, 64, free).release(true);
});
