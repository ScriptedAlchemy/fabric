# Fabric for TypeScript and coding agents

Install the [Fabric release](../README.md#install) in your Node project. The SDK uses the same Fabric home, enrollment, guest images and job history as the CLI. Run it from the machine that owns the project. Give `createFabric` a `project` or `home` path to change either default.

To use code from an enrolled provider, [load a published module](module-federation.md) with `fabric.capabilities.load()` or [connect to a service](module-federation.md#choose-where-the-code-runs) with `connectApplicationHost()`. The [affected tests tutorial](operators/federated-checks.md) combines a published policy with guest jobs.

## Control a published task

Use the publisher and digest from a [reviewed task release](remote-tasks.md). The following client accepts a greeting, supplies a default argument and checks the CPU request before Fabric starts the job.

```ts
import { createFabric } from "@fabric/cli/sdk";

const [publisher, artifactManifest] = (process.env.FABRIC_PIN ?? "").split("@");
if (!publisher || !artifactManifest) throw new Error("Set FABRIC_PIN first.");
await using fabric = createFabric({
  releases: {
    pins: [{ publisher, artifactManifest }],
    beforeCall({ name, args, task }) {
      if (name !== "repo.greet" || task.execution === "workspace") {
        throw new Error("Task outside this client's policy.");
      }
      if (Array.isArray(args) && !args.length) return ["team"];
    },
    beforeDispatch({ resources }) {
      if ((resources.cpus ?? 1) > 2) throw new Error("CPU budget exceeded.");
    },
  },
});

console.log(await fabric.tasks());
const result = await fabric.call("repo.greet");
console.log(result.origin.providerName, result.resources, result.stdout.toString());
if (result.id) console.log(await fabric.inspect(result.id));
```

`tasks({ from })` verifies each advertised task against a pinned manifest without evaluating JavaScript. Omit `from` to list all approved sources. The release provider in `result.origin` supplies the code. The job receipt identifies the machine that executed the command.

`beforeCall` runs after checking the inputs and file grants, before loading the task. Return replacement arguments, return nothing to keep them, or throw to refuse. `beforeDispatch` receives a copy of the generated command and resolved resources after the module runs. Throw to stop the job. Both hooks can be async and apply only to this client’s `call` method. The hooks do not sandbox JavaScript or set policy for other clients.

Pass a string array for a positional task or an object for declared inputs. For example, the [training task](remote-tasks.md#give-a-coding-agent-a-named-tool) accepts `fabric.call("train", { dataset: "experiment-42", epochs: 5 }, { workspace: "training" })` on a client pinned to that release and allowed to run it. Grant a project with `{ project: "." }` only when the task requests one. Each call requires its own grant even if the client has a default project.

## Run a command

```ts
import { createFabric } from "@fabric/cli/sdk";

await using fabric = createFabric({ project: process.cwd() });
const result = await fabric.run("npm", ["test"]);
console.log(result.exitCode, result.stdout.toString());
```

`fabric.run(file, args, options)` starts one Linux guest on this machine with the project mounted read-write at `/workspace`, waits for the command and returns its result. Arguments travel individually and no shell parses them. A nonzero exit is an ordinary result with the exit code and the guest's output. `result.id` identifies the job in history.

## Run the same command many times

```ts
const test = fabric.task("npm", ["test"], { placement: "fleet", image: "node:24-bookworm" });
await test.run();
await test.run(["--", "--runInBand"]);
const results = await test.map([["--", "src/a.test.ts"], ["--", "src/b.test.ts"]], { concurrency: 2 });
```

`fabric.task(file, args, options)` fixes a program, its leading arguments and its options. Every `run`, `submit`, `map`, `mapSettled` and `plan` call adds its own arguments after the leading ones, so `test.run(["--", "--runInBand"])` runs `npm test -- --runInBand`. The task copies the leading arguments, options, environment variables and stdin when you create it, and later changes to your arrays or objects do not reach it. `fabric.task(file, options)` without leading arguments still works. A task places each job on the fleet unless its options say otherwise.

## Preview a run

```ts
const plan = await fabric.plan("npm", ["test"], { placement: "fleet", cpus: 2 });
console.log(plan.mode, plan.placement, plan.filesystem, plan.files);
```

`fabric.plan(file, args, options)` and `task.plan(args)` pass the CLI the flags the matching run would use, with `fabric run --dry-run --json`, and return its plan: program name, mode, placement, Span members when chosen, reason, filesystem, mounted files, network, requested size and working directory. Planning starts no guest, pulls no image, executes no project code and records no job. The plan omits the command's arguments and environment values. Admission, images and file access are checked only when the job runs. The SDK rejects a plan whose JSON has a missing, unknown or invalid field, and a CLI usage error rejects with the CLI's message.

## Submit and follow a job

```ts
const job = fabric.submit("npm", ["test", "--", "--runInBand"], {
  placement: { on: "beta" },
  image: "node:24-bookworm",
  onStdout(bytes) { process.stdout.write(bytes); },
});
console.log("job", await job.id);
const result = await job.result;
console.log(result.exitCode, (await fabric.inspect(await job.id)).placement);
```

`fabric.status()` lists enrolled machines and current capacity. `fabric.submit` returns the job ID before the command finishes. If the CLI fails before creating a job, `job.id` rejects and `result.id` is absent. Check `stderr` and `diagnostics` for the reason.

Pass an `AbortSignal` as `signal` or call `job.cancel()` to cancel a submission. The local result rejects. A second client sharing the home can request cancellation with `fabric.cancel(id)`. Inspect the job to see its final state. Client disposal cancels outstanding submissions and closes owned sessions. Named environments and saved actors persist across clients.

The project is mounted read-write at `/workspace` by default. Pass `project: false` to omit it. Pass `placement: "project"` to use the [placement in `fabric.ts`](project-commands.md#choose-providers-for-a-repository), or choose `"local"`, `"fleet"`, `"distributed"`, `"auto"` or `{ on: name }` explicitly. Pass `requires: ["arm", "host=linux"]` to accept only providers that match those [requirement terms](placement.md#requirement-terms). `"portable"` starts a local Wasm guest with the stock filesystem and takes an explicit project directory to mount files. Set `network: "isolated"` (the default) or `"direct"`. Direct networking lets a guest reach networks accessible to its provider's host and works in local, portable, fleet, distributed, image and root runs. A native direct guest gets a NAT interface, default route and resolver in its private overlay. Placement `"auto"` cannot be combined with `"direct"`. Fleet placement uses only providers that advertise direct networking, named and distributed placements require every selected provider to advertise it, and an operator enables that advertisement with `--allow-guest-network`. A provider without approval refuses a direct job before reserving it, allocating a work disk or booting. Job history records the requested network and guest receipts include it. These commands run in Linux guests. Host workspace commands use `fabric shell` or [`fabric on ... --workspace NAME`](placement.md#run-macos-tools-or-cuda-on-a-host) and require separate approval.

Pass `stdin` as a string or byte array. The SDK copies the bytes at submission. Output callbacks receive bytes as the CLI delivers them, including bytes beyond the capture limit, and can return promises to apply backpressure. If a peer job stops at its deadline while output is still waiting for the submitter, the provider can discard that output and report the undelivered bytes in the job receipt or loss reason. The result captures the first 1 MiB of each output stream and diagnostics separately. Check `clipped` before parsing captured output. `fabric.jobs()`, `fabric.inspect(id)` and `fabric.logs(id)` read the same retained history as the CLI without creating a database. Logs contain combined raw output, capped at 1 MiB per retained job.

## Task maps and reusable sessions

```ts
const check = fabric.task("sh", {
  placement: "fleet",
  image: "node:24-bookworm",
  cpus: 2,
  memoryMiB: 1024,
});
const results = await check.map([["scripts/lint.sh"], ["scripts/unit.sh"]], { concurrency: 2 });
for (const r of results) console.log(r.id, r.exitCode, r.stderr.toString());
```

Each task invocation submits a fresh guest job. Use `check.run(args)` for one result or `check.submit(args)` to get a cancellable submission. The fleet scheduler chooses a provider with capacity for each job. A command can write to the shared project, so give concurrent writers separate output paths.

Both map methods validate arguments before dispatch, preserve input order and accept `{ concurrency, signal }`. Concurrency defaults to four. Nonzero exits are ordinary command results. If a submission rejects, `map` cancels the remaining work and rejects. Use `mapSettled` to keep each outcome and let the other inputs continue.

```ts
const outcomes = await check.mapSettled([["scripts/lint.sh"], ["scripts/unit.sh"]]);
for (const outcome of outcomes) {
  if (outcome.status === "fulfilled") console.log(outcome.value.id, outcome.value.exitCode);
  else console.error(outcome.id, outcome.reason);
}
```

Aborting a map cancels active submissions and leaves queued inputs unstarted. `mapSettled` reports rejected entries for both, with a job ID when available. The scheduler may move a confirmed admission refusal. After an uncertain submission or a lost accepted job, inspect the receipt and effects before issuing a new command.

For repeated commands in already booted guests, open one session and reuse it. Eligible child processes can execute on a second member. The command’s threads run in the member that starts it.

```ts
await using session = await fabric.session({ providers: ["alpha", "beta"], cpus: 2, memoryMiB: 512 });
console.log(await session.run("uname", ["-sm"]));
console.log(await session.run("sh", ["-c", "echo $HOME"]));
```

`session()` accepts `network: "isolated" | "direct"` for every member; direct networking requires every selected member provider to advertise it with `--allow-guest-network` and otherwise refuses before reserving or booting any guest. `session()` loads the Node Module Federation `span` expose from the installed manifest. That remote verifies its Span member, stub and trampoline against the SHA-256 values in its own asset manifest. To use a release hosted elsewhere, pass `manifestUrl: new URL("https://fabric.example/releases/v1/node/mf-manifest.json")` to `createFabric`. Choose a trusted source because these modules execute in your Node process. Ordinary CLI-backed commands use the installed CLI’s runtime.

## Named environments and files

```ts
const env = await fabric.environments.create("compiler", { from: ".", on: "beta", image: "node:24-bookworm" });
await env.files.write("hello.mjs", 'console.log("hello")\n');
const hello = await env.exec("node", ["hello.mjs"]);
console.log(hello.stdout.toString());
await env.stop();
console.log(await env.files.readText("hello.mjs"));
await env.snapshot("before-edit");
const branch = await fabric.environments.fork("before-edit", "experiment");
for (const { kind, name, state } of await fabric.environments.list()) console.log(kind, name, state);
await branch.files.write("hello.mjs", 'console.log("experiment")\n');
await branch.remove();
await fabric.environments.removeSnapshot("before-edit");
await env.remove();
```

Use `{ live: ".", placement: "fleet" }` to work directly in the project or `{ git: ".", base: "origin/main", image: "node:24-bookworm" }` for a [private branch](environments.md#work-on-a-pr). For several repositories, pass an array to `git`. For Span, pass `placement: "span"` and optionally `providers: ["alpha", "beta"]`. Use `await env.check("npm", ["test"], { on: "beta" })` to discard writes in a separate native guest, or `env.submitCheck` to get the job ID first. To accept any matching provider, omit `on` and pass `requires: ["arm", "host=linux"]`. Pass `base: "origin/main"` and `expect: ["package-lock.json=SHA256"]`, one `PATH=SHA256` string per file, to sample the inputs before and after the check as `fabric env check --base --expect` does. The [day recipe](environments.md#a-day-in-one-repository) explains what a verified check shows. The samples are not atomic and prove no provenance. Pass `frozen: true` to check a [private copy](environments.md#check-a-frozen-copy-and-keep-its-outputs) taken before the command starts, and `output: ["dist/index.html"]` to publish declared files from that copy. With a single `from`, `live` or `git` directory, `await fabric.environments.create("app", { live: ".", placement: "project" })` saves the placement from `fabric.ts` when it creates the environment.

With `from`, `create` copies the selected source into an owned workspace and accepts `idleTimeout` (a duration such as `"10m"`), `allowDispatch: true` and `network: "isolated" | "direct"` as well as placement, image, backend and size options. Direct networking requires the selected provider to advertise it with `--allow-guest-network`. `fabric.environments.list()` returns environments and snapshots with their IDs, configuration and current state. `fabric.environments.get(name)` reconnects by name. `exec` starts a stopped environment and later commands reuse the running guest. Use `env.submit` to get a job ID before the command finishes. Stopping retains the workspace. If a session is `interrupted`, the next `exec` or `start` releases its workspace export and boots a fresh guest without replaying commands. Call `env.stop()` first to read files before a new guest starts. `allowDispatch` lets an interactive CLI shell in the environment run `fabric on` checks. `allowCuda: { workspace: "train", image: "sha256:DIGEST" }` adds a [CUDA grant](environments.md#send-cuda-work-from-the-shell) and needs `allowDispatch: true`. `forward: ["5173", "8080:3000"]` saves [port forwards](environments.md#forward-a-guest-port) for interactive shells. `fromTask: { name: "repo.test", pin: "PUBLISHER@DIGEST" }` takes the guest settings from a [published task](remote-tasks.md#open-an-environment-from-a-task).

Stop the environment before using its file methods, taking a snapshot or removing it. Paths are relative to the workspace. Parent directories must exist and paths cannot cross symlinks. `files.write(path, data)` takes text or bytes. `files.read(path)` returns a Buffer and `files.readText(path)` rejects invalid UTF-8. Both read up to 1 MiB. Use `files.stream(path, sink)` for larger files. Environment and file methods accept `{ signal }` in their options. If a change is interrupted, check the listing or the file contents before trying again.

## Stateful actors

An actor runs a command in a named environment for each message. Its worker reads one JSON object with `id`, `state` and `message` from stdin. It returns exactly one JSON object with `state` and `reply` on stdout. Diagnostics belong on stderr. Committed state and request IDs live in the caller’s Fabric home. Use an explicit call ID when you may need to reconnect.

```ts
const env = await fabric.environments.create("workers", { image: "node:24-bookworm", on: "beta" });
await env.files.write("counter.mjs", [
  'import { readFileSync } from "node:fs";',
  'const { state, message } = JSON.parse(readFileSync(0, "utf8"));',
  'const next = state + message;',
  'console.log(JSON.stringify({ state: next, reply: next }));',
].join("\n"));
const counter = await fabric.actor("count", {
  environment: env.name, command: ["node", "counter.mjs"], initialState: 0,
});
console.log(await counter.call(2, { id: "order-348" }));
```

Calls through one handle execute in order. A call from another handle encounters a busy actor while a message is outstanding. Each message, state and reply must fit 1 MiB, and the complete worker response must fit the output capture limit. Repeating a committed call ID with the same JSON serialization returns its saved reply. Preserve the order of object keys as emitted by `JSON.stringify`, including in nested objects.

Pass `{ id, signal }` to `call`. Cancelling a queued message releases its caller immediately and leaves the actor’s state unchanged. A confirmed failure before dispatch, such as a missing named environment, releases the call ID so it can be submitted again. Once dispatched, a cancellation, lost process, invalid output or nonzero worker exit leaves an unresolved call and blocks later calls. Catch `ActorOutcomeUnknown` from `@fabric/cli/sdk` to get the call’s `id`, the original `cause` and the worker’s `jobId` when available.

Reconnect with `await fabric.actor("count")` and read `await counter.status()`. If the worker's exit was unconfirmed, wait for the submitting CLI to exit and run `await env.stop()` to finish cleanup. Keep the environment stopped through recovery. When the worker confirmed its exit but returned an error or invalid reply, the session can stay running. Check for external effects, then call `await counter.recover(id, state, reply)` to commit your verified result. `await counter.remove()` deletes the actor and its request history. Remove the environment separately when its files are no longer needed.

## Coding agents

For named tools from a trusted release, configure the MCP client to start `fabric agent --pin PUBLISHER@DIGEST`. [Task mode](remote-tasks.md#give-a-coding-agent-a-named-tool) generates tool schemas from the release and omits the general command tool.

Point an MCP client’s stdio configuration at your installed Fabric executable and project directory.

```json
{
  "mcpServers": {
    "project-runner": {
      "command": "fabric",
      "args": ["agent", "--project", "/absolute/path/to/repo"]
    }
  }
}
```

`fabric_run` takes `command`, an optional `args` array and optional UTF-8 `stdin`. It starts a guest with read-write access to the chosen project and returns stdout, stderr, diagnostics and the job ID. Each displayed output stream is capped at 64 KiB. `fabric_jobs` lists retained jobs from this session, including work in progress. `fabric_job` takes a full job ID from that list and returns its state and up to 64 KiB from the tail of the retained combined output. The retained output is the first 1 MiB of the job's output. Use these tools to check for effects after cancelling a request.

Pass `--environment NAME` to scope the agent to an existing environment. While stopped, `fabric_read` takes a relative `path` and `fabric_write` takes `path` and UTF-8 `text`. The first `fabric_run` starts the environment. `fabric_check` takes a command and optional arguments and runs beside it with private writes in a separate native guest. Use guest commands for files while it runs, or stop it through the CLI or SDK to resume using the file tools. Disconnecting cancels pending calls and leaves the environment available.
