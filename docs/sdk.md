# Fabric for TypeScript and coding agents

Install the [Fabric release](../README.md#install) in your Node project. The SDK uses the same Fabric home, enrollment, guest images and job history as the CLI. Run it from the machine that owns the project. Give `createFabric` a `project` or `home` path to change either default.

To use code from an enrolled provider, [load a published module](module-federation.md) with `fabric.capabilities.load()` or [keep a service on the provider](#keep-a-service-on-an-enrolled-provider) with `fabric.services()`. The [affected tests tutorial](operators/federated-checks.md) combines a published policy with guest jobs.

## Generate typed names and tasks

`fabric bindgen` writes `fabric.generated.ts` from your enrollment. Commit the file with your code.

```sh
fabric bindgen
fabric bindgen --pin "$FABRIC_PIN"
```

Without an explicit `--pin`, even when `FABRIC_PIN` is set, the file names the ready providers and the workspaces that have one ready owner. A name that two providers share is left out. With one trusted `--pin`, the file also has the release's tasks and its service contracts. Bindgen reads the pinned manifest from an enrolled provider and refuses a provider that advertises different capabilities for the same pin. It never loads task or service code. The file contains no private paths, credentials or task bodies. `--out FILE` writes another file.

Import `createFabric` from the generated file. The examples use a TypeScript project with `"type": "module"` in `package.json`. For an explicit ES module in another project, use `--out fabric.generated.mts` and import that file. The editor then completes and checks task names, task inputs, provider names and workspace names. For `fabric.capabilities.load(name, version)` it checks the version against the named capability. This client accepts only the generated pin. The example uses the `train` task from [Give a coding agent a named tool](remote-tasks.md#give-a-coding-agent-a-named-tool).

```ts
import { createFabric } from "./fabric.generated.ts";

await using fabric = createFabric();
const result = await fabric.tasks.train({ dataset: "experiment-42", epochs: 5 }, { workspace: "training" });
console.log(result.exitCode, result.stdout.toString());

// @ts-expect-error epochs is an integer input.
await fabric.tasks.train({ dataset: "experiment-42", epochs: "5" }, { workspace: "training" });
// @ts-expect-error a workspace task needs a workspace grant.
await fabric.tasks.train({ dataset: "experiment-42", epochs: 5 });
```

The generated client grants nothing. Each call to a workspace task names its workspace, and each call to a task with `files: "project"` names its project. The workspace owner still approves you, and every call checks the pin against current membership. The task's publisher and the workspace owner can be different machines. `fabric.call("train", input, options)` takes the same checked arguments, and `fabric.listTasks()` lists the pinned tasks.

Run the check in CI or in a pre-commit hook with the same `--pin` and `--out`.

```sh
fabric bindgen --pin "$FABRIC_PIN" --check
```

The check writes nothing. It fails with `Bindings are stale` when the enrollment or the release no longer matches the file, and with `Bindings are missing` when there is no file.

For a name you choose at run time, such as a provider read from a configuration file, import `createFabric` from `@fabric/cli/sdk` instead. That client takes strings and any number of pins, and Fabric refuses an unknown name when the call runs.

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

## Keep a service on an enrolled provider

A provider started with `--application-host MODULE` keeps services in its own process between calls. [Call a service on an enrolled provider](operators/application-services.md#call-a-service-on-an-enrolled-provider) sets up the provider side with the `counters` host on `fleet-2`. Generate bindings with that release's pin, then open a service session.

```ts
import { contracts, createFabric, releasePin } from "./fabric.generated.ts";

const Counter = contracts["demo.counter"];
await using fabric = createFabric();

await using owner = await fabric.services("fleet-2", "counters");
const visits = await owner.create({
  name: "visits", contract: Counter, release: releasePin.artifactManifest, resources: { state: "state" },
});
await visits.add(7);

await using observer = await fabric.services("fleet-2", "counters");
const reader = await observer.attach("visits", Counter, releasePin.artifactManifest);
console.log(await reader.read(null));
```

The observer reads 7, the count the owner left. Each verb in the contract is a typed method on the handle. A wrong verb name or input type fails to compile.

The session that calls `create` owns the service. Disposing `owner` closes `visits` and then the connection. A session from `attach` only observes. Disposing `observer` detaches and leaves the service running. Closing the Fabric client disposes every session it opened. A failed close keeps the session, so you can call `dispose()` again.

`attach` checks the running descriptor against your contract and refuses a mismatch. Pass the expected release digest as the third argument to also refuse a service that runs other code. That refusal detaches and leaves the service alone. Each request and each reply fits in 64 KiB. A call whose reply is lost rejects, and Fabric does not send it again. Check the service state before you repeat it.

Use `connectServices(from, host, { home })` from `@fabric/cli/sdk` without a client. `connectApplicationHost()` still gives the untyped host with string verbs.

## Read a streaming verb one item at a time

A verb built with `stream(input, item, description)` from `@fabric/application/contract` returns an async iterable. Fabric asks the service for the next item only when your loop pulls one. Continue the session above with the counter's `countdown` method.

```ts
for await (const n of reader.countdown(7)) {
  console.log(n);
  if (n === 5) break;
}
```

The loop prints 7, 6 and 5. The [guest counter](../demos/services/README.md#run-a-python-service-in-a-guest) shows how to serve a stream from Python.

Leaving the loop by `break`, `return` or a thrown error ends the stream. An aborted `signal` in the call options does the same. Closing or detaching the handle ends its open streams. Wait for each pull before asking for another. Remote cursors expire after 30 seconds between pulls. Each pull also has a request deadline, 30 seconds by default. For a remote watch, have the producer send periodic updates within that deadline.

## See where a call ran

Pass `onTrace` to a task call or to a service method.

```ts
await fabric.tasks.train({ dataset: "experiment-42", epochs: 5 }, {
  workspace: "training",
  onTrace(event) { console.log(event.seq, event.phase); },
});
```

A task call that runs reports `requested`, `pinned`, `planned`, `dispatched` and `settled`, in that order. A call refused before dispatch goes from its last phase to `settled`. `pinned` names the publisher, the manifest digest and the provider that served the release. `planned` gives the execution kind, the placement and the declared resources. `dispatched` gives the job ID. `settled` gives the outcome, the exit code and `ranOn`, which holds the provider, the backend and the placement decision from the job receipt. A service call reports `requested` and `settled`, with the release on `create` and `attach` and the item count on a stream. Every event of one call has the same `call` ID.

Events carry no arguments, inputs, results, output, file paths or credentials. An error appears as a kind and a Fabric code, never as its message. An observer that throws does not change the call. The trace reports the placement Fabric already chose. It does not choose a provider.

## What the generated file does not check

- The file records the names and release at generation time. Run `--check` with access to the same enrollment to detect changes. Calls still depend on the current owners, available release and permissions.
- The types come from the sealed descriptor. Fabric still validates every remote input and result against that descriptor, because the service code can return any value.
- A task's `run` function executes in your Node process with your permissions. A service runs in its provider's process with that process's authority. Pin only code you would run yourself.
- A service lives as long as its provider process. Nothing restores it after a restart.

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
console.log(plan.mode, plan.placement, plan.access, plan.files);
const live = await fabric.plan("uname", ["-sm"], { placement: "fleet", project: false, cpus: 4, checkProviders: true });
console.table(live.eligibility);
```

Both `fabric.plan(file, args, options)` and `task.plan(args)` return the CLI's JSON plan. It includes the program, placement, project access, mounts, network, requested resources and any explicit platform or time limits. Arguments and environment values stay private. Planning starts no guest, pulls no image, executes no project code and records no job.

Pass `checkProviders: true` for a fleet or Span plan to [sample current offers](project-commands.md#choose-where-to-run). Check `verification` before reading `eligibility`. A snapshot reserves nothing. The provider checks admission when the job runs. The SDK rejects invalid plan fields and reports CLI usage errors.

## Read job records

Pass `onRecord` to receive the job ID at registration and the outcome when the CLI settles the job. The result includes `settled` when present. A registered job can outlive a disconnected caller. Use its ID to check the outcome before submitting more work.

For shell integrations, `fabric run --record-fd 3 --no-project uname -sm 3>job.jsonl` writes one `registered` line and one `settled` line for a completed submission. Each JSON line is at most 4,096 bytes including its newline. Use a separate descriptor for `--report-fd`. Guest stdout and stderr stay separate. Only a confirmed guest exit has an `exitCode`. The record's `clipped` flags describe lost output on each stream. The retention limit for `fabric logs` is independent.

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

The project is mounted read-write at `/workspace` by default. With `placement: "fleet"` or `{ on: name }` the guest gets a [private copy](project-commands.md#copied-and-live-project-files) instead, and `live: true` mounts the directory itself. Pass `project: false` to omit it. Pass `placement: "project"` to use the [placement in `fabric.ts`](project-commands.md#choose-providers-for-a-repository), or choose `"local"`, `"fleet"`, `"distributed"`, `"auto"` or `{ on: name }` explicitly. Pass `requires: ["arm", "host=linux"]` to accept only providers that match those [requirement terms](placement.md#requirement-terms). `"portable"` starts a local Wasm guest with the stock filesystem and takes an explicit project directory to mount files. Set `network: "isolated"` (the default) or `"direct"`. [Direct networking](project-commands.md#choose-a-toolchain-and-network) requests outbound access for local, portable, fleet, distributed, image and root runs. Placement `"auto"` cannot be combined with `"direct"`. Fleet placement uses only providers that advertise direct networking, named and distributed placements require every selected provider to advertise it, and an operator enables that advertisement with `--allow-guest-network`. A provider without approval refuses a direct job before reserving it, allocating a work disk or booting. Job history records the requested network and guest receipts include it. These commands run in Linux guests. Host workspace commands use `fabric shell` or [`fabric on ... --workspace NAME`](placement.md#run-macos-tools-or-cuda-on-a-host) and require separate approval.

Pass `inputs: { NAME: path }` to hand the command files of any size. The guest reads each one read-only at `/fabric/inputs/NAME`, a relative path is resolved against the project, and the job receipt lists each input's `name`, `bytes` and `sha256`. The file is read when the job starts, not when a task is created. Distributed placement refuses inputs. [Named inputs](operators/local-guests.md#pass-files-as-named-inputs)

Pass `stdin` as a string or byte array. The SDK copies the bytes at submission. Output callbacks receive bytes as the CLI delivers them, including bytes beyond the capture limit, and can return promises to apply backpressure. If a peer job stops at its deadline while output is still waiting for the submitter, the provider can discard that output and report the undelivered bytes in the job receipt or loss reason. The result captures the first 1 MiB of each output stream and diagnostics separately. Check `clipped` before parsing captured output. `fabric.jobs()`, `fabric.inspect(id)` and `fabric.logs(id)` read the same retained history as the CLI without creating a database. Logs contain combined raw output, capped at 1 MiB per retained job.

## Build a root image

```ts
import { createFabric } from "@fabric/cli/sdk";

await using fabric = createFabric();
const built = await fabric.buildImage(
  { from: "ghcr.io/actions/actions-runner:2.321.0", setup: image => image.install("git", "curl") },
  { out: "tools.tar" },
);
const result = await fabric.run("git", ["--version"], { root: built.archive, project: false, ...(built.user && { user: built.user }) });
console.log(result.stdout.toString());
```

`buildImage` runs a JS setup recipe against a Docker base image and saves the result as a root tar. The recipe runs as trusted code on this machine, outside any guest. [Build a root image with a script](image-build.md) covers recipes, inputs and what the saved tar does and does not carry.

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

`session()` accepts `network: "isolated" | "direct"` for every member. Direct networking requires every selected member provider to advertise it with `--allow-guest-network`. Otherwise the call refuses before reserving or booting any guest. `session()` loads the Node Module Federation `span` expose from the installed manifest. That remote verifies its Span member, stub and trampoline against the SHA-256 values in its own asset manifest. To use a release hosted elsewhere, pass `manifestUrl: new URL("https://fabric.example/releases/v1/node/mf-manifest.json")` to `createFabric`. Choose a trusted source because these modules execute in your Node process. Ordinary CLI-backed commands use the installed CLI's runtime.

## Call a host function from a guest

Use `runWithHostCalls(session, command, args, { contract, calls })` from `@fabric/application` to grant specific unary functions to one command. Its stdout and stdin carry requests and replies. A handler can be a local function or a method from an approved service on another provider. [Call a host function from Linux](host-calls.md) includes the protocol and an iOS build.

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
