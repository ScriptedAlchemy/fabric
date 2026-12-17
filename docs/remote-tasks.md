# Publish a command as a task other machines can call

Write one `fabric.ts` with a literal `task` export and a `run` function. Fabric bundles it with Rspack and publishes it as a Module Federation remote. Any enrolled machine with the trusted release pin can discover the command with `fabric tasks` and run it with `fabric call`. The author needs no bundler config or project-local install.

## One file for local defaults and published tasks

The optional [`project` export](project-commands.md#choose-providers-for-a-repository) supplies defaults for ordinary commands. A file with only `project` works without a build. To publish a task, add `task` and `run`. The scheduler uses the task’s own requirements even when the caller grants access to a checkout with different defaults. The entire module can be included in the release, so keep private values out of every export.

Fabric generates `mf-manifest.json` to locate the bundled code and `artifact-manifest.json` to bind its hashes and task declarations to a release. Both live in Fabric’s home. You never maintain either file.

## Try it on one machine

From a [built checkout](reference.md#build-from-source), run the [artifact check](../demos/consumer/tasks.mjs).

```sh
node demos/consumer/tasks.mjs
```

Two temporary providers enroll on this machine. Only `fleet-2` publishes [the verification task](../demos/consumer/verify.ts). The consumer discovers the input names and resource request before loading the code. It shares a folder containing one file, checks the file against its expected SHA-256, changes the file and repeats the check. Look for `app.js: OK` and then `app.js: FAILED`. The second result proves the check caught the edit. Both jobs have a guest receipt that names the provider that actually ran them.

Add `--wasm` to compile with portable Rspack. The demo removes its temporary Fabric homes, including any compiler download, when it exits.

## Write and call a task

Use two [paired machines](setup.md#find-a-machine-on-the-lan) running the same Fabric build. Machine A publishes the task. Machine B calls it.

1. On A, make an empty directory and save this file in it as `fabric.ts`.

   ```ts
   export const project = { cpus: 2, placement: "fleet" };

   export const task = {
     name: "repo.greet",
     description: "Print a greeting",
     cpus: 1,
     memoryMiB: 256,
   };

   export function run(args: string[]) {
     return ["printf", "hello %s\n", args[0] ?? "world"];
   }
   ```

   Try `fabric run --dry-run --placement project echo hello` in that directory. The plan requests two CPUs. The published greeting requests one CPU.

2. Add `--publish-task` to A’s provider startup command and restart the provider. Keep its other options. A member with saved enrollment can use the following command.

   ```sh
   fabric join --publish-task ./fabric.ts
   ```

   On a seed, use `fabric up --publish-task ./fabric.ts`. Repeat the flag for more tasks. The provider builds one sealed release in its private Fabric home and prints `export FABRIC_PIN=SHA256:…@…` on stderr. Every enrolled member can read the published files. Keep credentials out of source and imported modules.

3. Copy that export line to B through a trusted channel. The part before `@` identifies the publisher. The second part pins the exact release. Review the code before you trust it. On B, paste the line and inspect the task.

   ```sh
   export FABRIC_PIN='PUBLISHER@DIGEST'
   fabric tasks
   fabric call repo.greet --dry-run
   ```

   These commands verify the manifest and show declared inputs and resources. They never evaluate task JavaScript, reserve capacity or check whether a machine currently fits.

4. Call the task on B.

   ```sh
   fabric call repo.greet -- Zack
   ```

   The job prints `hello Zack`.

This example receives everything after `--` as an array of strings. With no arguments, the task prints `hello world`.

## What happens during a call

`fabric call` checks the pin against the current membership and the publisher's advertisement. It loads the release and calls `run(args)` in its own Node process. It then submits the command that `run` returned as a job. The scheduler picks the provider that runs the job from the task's requirements. That provider can be a different machine from the publisher.

Each `fabric tasks` or `fabric call` checks the pin you supply, even when the release is cached.

## Pick the pin and the publisher

`--pin PIN` overrides `FABRIC_PIN` for one command.

```sh
fabric call repo.greet --pin 'PUBLISHER@DIGEST' -- Zack
```

`--from NAME` on `fabric tasks` or `fabric call` chooses which provider serves the release. It does not choose where the job runs. The scheduler still places the job by the task's requirements.

`--json` on `fabric tasks` prints the task list for a script or an agent.

## Open an environment from a task

A [named environment](environments.md) can take its guest settings from a published task. Pass the task name and one pin on the command line. `FABRIC_PIN` alone is not enough.

```sh
fabric env create greet --from-task repo.greet --pin 'PUBLISHER@DIGEST'
fabric env shell greet
```

Fabric reads the task's sealed listing from an approved provider and checks it against the pin. It takes the image, CPUs, memory, backend and requirements from the listing and never loads the task's code. A task with `execution: "span"` opens a Span environment. Other guest tasks get one fleet provider. A task with `execution: "workspace"` is refused, because it runs on a host. With `--from-task`, you cannot override resources, image, backend, placement or networking, or grant dispatch or CUDA access.

A task with `files: "project"` needs a workspace. Add `--live DIR`, `--from DIR` or `--git DIR` to `fabric env create`, or run `fabric dev --from-task repo.test --pin 'PUBLISHER@DIGEST'` in the checkout. `fabric env list --json` shows the task name and pin under `task`.

## Build separately or use portable Rspack

`fabric build` reads `fabric.ts` from the current directory by default. To publish a prebuilt release, choose one or more files and pass the printed path to your provider. This keeps compilation and downloads out of service startup.

```sh
fabric build lint.ts test.mjs
fabric join --publish-release RELEASE_PATH
```

Each file can be `.ts`, `.js` or `.mjs` and exports exactly one task. Every task in a release needs a unique `name`. Rspack bundles local imports. Bare package imports need to resolve on the build machine. Consumers need neither the source checkout nor those author dependencies. The executable the task returns must exist in the selected image or host workspace.

| Option | Effect |
| --- | --- |
| `--wasm` | Builds with the portable Wasm build of Rspack. By default Fabric tries native Rspack and switches to Wasm if the native binding is unavailable. |
| `--json` | Prints the result as JSON with `directory`, `publisher`, `artifactManifest`, `pin`, `compiler` and `tasks`. |

The first portable build needs npm and access to its registry or a populated npm cache. Fabric installs the pinned compiler with package scripts disabled under `$FABRIC_HOME/compilers`. Later builds reuse it offline. Node may print its experimental WASI warning. This choice affects bundling only. A task compiled with Wasm can still request native execution.

A provider reads the source at startup. Restart after edits, or rebuild and point it at the new release directory. Identical sealed bytes reuse the directory under `$FABRIC_HOME/releases`. When the digest changes, give callers the new pin. Keep an installed service’s startup options and use absolute paths for source or releases.

## Task fields

`task` must be a static object literal. Fabric reads it without running your code and publishes it as contract version 1.

| Field | Meaning |
| --- | --- |
| `name` | Required. The name callers pass to `fabric call`, such as `repo.greet`. |
| `inputs` | Optional map of required named arguments. Each type is `"string"`, `"integer"` or `"boolean"`. Without it, `run` receives a string array. |
| `description` | Optional. Shown by `fabric tasks`. |
| `requires` | Optional. Placement terms that a provider must all match, as in `fabric on`. For example `["arm", "host=linux"]`. [Choose a machine](placement.md) lists the terms. |
| `cpus` | Optional. vCPUs for the job. |
| `memoryMiB` | Optional. Guest RAM for the job in MiB. |
| `image` | Optional. A container image to run the command in. |
| `execution` | Optional. `"guest"` by default, or `"workspace"` or `"span"`. |
| `files` | Optional. `"project"` requires the caller to grant a read-write checkout. Without it the job gets no files. |

## Give a coding agent a named tool

For a training script already on an approved CUDA host, publish the following file as `train.ts`. The same declaration supplies the CLI help and the agent’s input schema.

```ts
export const task = {
  name: "train",
  description: "Run one training experiment on an approved CUDA host",
  inputs: { dataset: "string", epochs: "integer" },
  execution: "workspace",
  requires: ["cuda"],
  cpus: 2,
};

export function run({ dataset, epochs }: { dataset: string; epochs: number }) {
  if (epochs < 1) throw new Error("Choose at least one epoch.");
  return ["python3", "train.py", "--dataset", dataset, "--epochs", String(epochs)];
}
```

After setting the new pin, use the [registered workspace](placement.md) that contains `train.py` and its dependencies.

```sh
fabric call train --workspace training -- --dataset experiment-42 --epochs 5
fabric agent --pin "$FABRIC_PIN" --workspace training
```

The second command starts an MCP server over stdio. An agent sees `train` with required fields `dataset` and `epochs`. It sends `{"dataset":"experiment-42","epochs":5}`. The agent cannot replace the pin or choose a different workspace through those arguments. It also has `fabric_jobs` and `fabric_job` for this session. The general shell and file tools are absent in this mode.

Use an explicit `--pin` to start task mode. The environment variable alone leaves the regular agent unchanged. Without a grant, the agent omits tasks needing one. Choose either `--project DIR` or `--workspace NAME` at startup. A pin cannot be combined with `--environment`.

All named inputs are required once. On the CLI pass each as `--name value` after the separator, with `true` or `false` for booleans. The SDK accepts the same object as the agent. Fabric checks the inputs against the sealed declaration before loading the module. Validate application constraints such as ranges in `run`.

To check task names, inputs and grants in TypeScript, run `fabric bindgen --pin "$FABRIC_PIN"` and call `fabric.tasks.train(input, { workspace: "training" })` on the [generated client](sdk.md#generate-typed-names-and-tasks). The types grant nothing. The call still needs the workspace owner's approval.

## The command that run returns

`run(args)` returns an array. The first entry is the executable and the rest are its arguments. Fabric does not start a shell. To use shell syntax, return `["sh", "-c", SCRIPT]` yourself. `run` can be `async`.

`run` executes in the caller's Node process with that process's full permissions. It can read the caller's files and environment. Fabric calls it only after the pin check passes.

A task can also calculate additional needs from its arguments. For example, a guest task with `inputs: { full: "boolean" }` and a test image can choose a larger run.

```ts
export function run({ full }: { full: boolean }) {
  return full
    ? { command: ["npm", "test"], cpus: 4, memoryMiB: 4096, requires: ["arm"] }
    : ["npm", "run", "smoke"];
}
```

The object form can raise CPU or memory requests and add compatible guest requirements. It cannot change the execution mode, image, files or host selection. `--dry-run` shows only static declarations. Use [SDK middleware](sdk.md#control-a-published-task) to inspect or reject the resolved request before submission.

## Give the job files or a host

A guest task gets no files and an isolated network by default.

With `files: "project"`, each call needs `--project DIR`, as in `fabric call TASK --project . -- ARGS`. The job sees all of `DIR` read-write. Fabric never picks the directory for you. Fabric skips the checkout’s `project` settings and toolchain inference for this call. Declare any required image in the task.

With `execution: "workspace"`, the command runs on an approved host workspace through `fabric on`. Each call needs `--workspace NAME`. The task's `requires` must name the host capability, such as `["cuda"]` or `["macos"]`. A pin does not grant host access. The provider's own workspace approval still applies. A workspace task cannot set `memoryMiB` or `files`, and it can set `image` only for CUDA.

With `execution: "span"`, the command runs as a [span](span.md) across your ready providers. A span task does not take `requires`.

## Trust a task

A pin grants the release full authority in the caller's Node process. Pin only code you would accept into your own repository. `fabric tasks` and `fabric call` never trust a publisher on their own.

To stop calls to a release, remove the pin from the caller. To stop serving it, restart the provider without the corresponding `--publish-task` or `--publish-release` flag.

## Limits

A task is one command. Fabric does not run task graphs, keep a pool of warm workers or run setup steps before the command. A task cannot ask for a GPU count.

## When to write a release by hand

A task covers code that turns arguments into a command. For a function that runs in the caller and returns data, such as the test-selection policy in [Federated checks](operators/federated-checks.md), or a service that keeps state on its provider, build a release yourself. [Use code another machine publishes](module-federation.md) covers that flow. `fabric bindgen` types the service contracts in a pinned release as well as its tasks.
