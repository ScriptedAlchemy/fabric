# Import functions that run on another machine

Write the functions as an ordinary module:

```ts
// ci/checks.ts
export interface Pull { id: number }

export async function test(pull: Pull) {
  console.log("testing", pull.id);
  return { passed: true };
}
```

Name the machine once:

```ts
// fabric.config.ts
import { machine } from "@fabric/cli/machine";

export const checks = machine<typeof import("./ci/checks.ts")>("./ci/checks.ts", import.meta.url, { image: "node:26" });
```

The path appears twice because TypeScript needs it for the types and Fabric needs it to find the file. Then import the functions in any script, server or test:

```ts
import { checks } from "./fabric.config.ts";

const reports = await Promise.all(pulls.map(pull => checks.test(pull)));
```

Each call is a job on a machine of your fleet that has room. A call that finds none waits, for up to 24 hours unless you set `deadline`. The types come from the module, with nothing generated. It needs no loader or build plugin.

## Options

`machine()` takes `image`, `platform`, `source`, `cpus`, `memoryMiB`, `env`, `cwd`, `user`, `network`, `inputs`, `timeout`, `deadline`, `onStdout`, `onStderr` and `signal`. Relative paths start at the file that calls `machine()`. A job has none of your project's files. Ask for a copy of a directory with `source: "."` or `source: "../app"`, which each call copies again. A function that fails for want of a file says so in its error. The image needs Node.js 24 or newer.

Change them for some calls with `with`:

```ts
await checks.with({ signal, onStdout: bytes => { process.stdout.write(bytes); } }).test(pull);
```

Or let them depend on the call:

```ts
machine<typeof import("./ci/checks.ts")>("./ci/checks.ts", import.meta.url, ({ name, args }) => ({ image: "node:26", env: { CHECK: name } }));
```

## Streams

An async generator stays one. Its items arrive while it runs:

```ts
// ci/checks.ts
export async function* build(target: string) { yield { step: "compile", target }; }

// anywhere
for await (const step of checks.build("release")) console.log(step);
```

The function waits for each item to be on its way, so a slow reader slows it down. Leaving the loop stops the job.

## Values and errors

Arguments and results are JSON values. A `Date`, a `Map` or a class instance is refused with its path, because it would arrive as something else. A result can be up to 4 MiB.

An error the function throws rejects the call with the same name, message, stack, cause and plain fields. `instanceof` works for JavaScript's own errors. Compare `error.name` for your own classes, because an answer is data and never code.

When the function gave no answer, the call rejects with a `MachineError`. Its `outcome` is `timed-out`, `machine-lost`, `refused`, `cancelled` or `failed`, and `job` is the ID for `fabric logs`. A guest that ran out of memory or disk is reported as `failed` or `machine-lost` for now. Fabric never repeats a call.

## In a federation host

A program that already runs Module Federation can load a machine as a remote. The calls are the same ones:

```ts
import { createInstance } from "@module-federation/runtime";
import { fabricPlugin } from "@fabric/cli/machine-plugin";
import { checks } from "./fabric.config.ts";

const host = createInstance({ name: "app", remotes: [{ name: "checks", entry: "fabric:checks" }], plugins: [fabricPlugin({ checks })] });
const test = await host.loadRemote("checks/test");
await test(pull);
```

`loadRemote("checks")` answers the whole machine. This covers the machines in your own program. A machine that somebody else publishes is not loaded this way yet.

## What is sent

Fabric bundles the module with what it imports, once for each `machine()`, without running it here. The bundle is named by its SHA-256. Every call sends it over the job's own input, after the arguments, and the machine checks the digest before it runs any of it. A call without `source` or `inputs` publishes nothing, and the machine never has to connect back to you. A call shares nothing with another.

Bundling needs the module's source when the program runs. A deployed program without its sources cannot use this yet.
