import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { PassThrough, Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { Null, String, array, capability, stream, unary } from "../src/contract.ts";
import { createApplicationFabric } from "../src/fabric.ts";
import { connectGuestApplicationHost, serveGuestApplicationHost } from "../src/guest-host.ts";
import type { GuestServiceRunner } from "../src/guest-service.ts";
import { createLocalApplicationHost } from "../src/local-host.ts";
import type { LoadedApplicationCapability } from "../src/types.ts";

const Build = capability("test.build", 1, {
  build: unary(String, String, "Build slowly"),
  events: stream(Null, String, "Report slowly"),
  resume: unary(array(String), array(String), "Return a checkpoint"),
});
const until = async (ready: () => boolean) => { while (!ready()) await setImmediate(); };

function loaded(service: Pick<LoadedApplicationCapability, "invoke" | "stream">): LoadedApplicationCapability {
  return { release: "a".repeat(64), contractVersion: Build.version, descriptor: Build.descriptor, instance: {},
    ...service, async close() {} };
}

/** Serves both protocol ends in this process, over the same byte streams a guest command has. */
function guestRunner(load: () => Promise<LoadedApplicationCapability>): GuestServiceRunner {
  const host = createLocalApplicationHost({ id: "guest", load });
  return {
    async run(_command, _args, { stdin, onStdout, signal }) {
      const output = new PassThrough();
      output.on("data", bytes => { void onStdout!(bytes); });
      const input = Readable.from(stdin as AsyncIterable<Uint8Array>);
      signal!.addEventListener("abort", () => input.destroy(), { once: true });
      await serveGuestApplicationHost(host, input, output);
      return { exitCode: 0 };
    },
  };
}

test("guest host work outlasts the request deadline and still ends on cancellation", { timeout: 20_000 }, async t => {
  const opening = Promise.withResolvers<void>(), built = Promise.withResolvers<string>(), event = Promise.withResolvers<string>();
  let loads = 0, calls = 0, pulls = 0, cancelled = 0;
  const runner = guestRunner(async () => {
    loads++;
    await opening.promise;
    return loaded({
      invoke(_verb, _input, options) {
        calls++;
        options!.signal!.addEventListener("abort", () => { cancelled++; }, { once: true });
        return built.promise;
      },
      async *stream() { pulls++; yield await event.promise; },
    });
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const guest = await connectGuestApplicationHost(runner, "node", [], { cwd: "/" });
  try {
    const creating = createApplicationFabric({ hosts: [guest] }).create({ name: "build", contract: Build });
    await until(() => loads === 1);
    t.mock.timers.tick(10 * 60_000);
    opening.resolve();
    const service = await creating;
    const building = service.build("one");
    const pulling = service.events(null)[Symbol.asyncIterator]().next();
    const abort = new AbortController();
    const stopping = assert.rejects(service.build("two", { signal: abort.signal }), /caller stopped/);
    await until(() => calls === 2 && pulls === 1);
    t.mock.timers.tick(10 * 60_000);
    abort.abort(new Error("caller stopped"));
    await stopping;
    await until(() => cancelled === 1);
    built.resolve("built");
    event.resolve("reported");
    assert.equal(await building, "built");
    assert.deepEqual(await pulling, { done: false, value: "reported" });
  } finally {
    opening.resolve();
    built.resolve("built");
    event.resolve("reported");
    await guest.terminate();
  }
});

test("guest host messages carry up to 1 MiB each way and an oversized one fails only its call", { timeout: 20_000 }, async () => {
  const page = "é".repeat(30_000);
  const runner = guestRunner(async () => loaded({
    invoke: async (_verb, input) => (input as string[])[0] === "grow" ? Array<string>(20).fill(page) : input as string[],
  }));
  const guest = await connectGuestApplicationHost(runner, "node", [], { cwd: "/" });
  try {
    const service = await createApplicationFabric({ hosts: [guest] }).create({ name: "build", contract: Build });
    const large = Array<string>(16).fill(page);
    assert.deepEqual(await service.resume(large), large);
    await assert.rejects(service.resume(Array<string>(20).fill(page)), /exceeds 1048576 bytes/);
    await assert.rejects(service.resume(["grow"]), /exceeds 1048576 bytes/);
    assert.deepEqual(await service.resume(["still connected"]), ["still connected"]);
  } finally { await guest.terminate(); }
});

test("a guest host failure reports its latest diagnostics", async () => {
  const runner: GuestServiceRunner = { async run(_command, _args, { onStderr }) {
    for (let index = 0; index < 40; index++) await onStderr!(Buffer.alloc(64 * 1024, "old "));
    await onStderr!(Buffer.from("the actual "));
    await onStderr!(Buffer.from("cause\n"));
    return { exitCode: 3 };
  } };
  await assert.rejects(connectGuestApplicationHost(runner, "node", [], { cwd: "/" }), (error: Error) => {
    assert.match(error.message, /ended: exit 3: .*the actual cause$/s);
    assert.ok(error.message.length < 2200);
    return true;
  });
});
