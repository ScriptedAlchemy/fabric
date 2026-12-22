# Choose checks from a policy another machine publishes

A repository has rules that decide which checks a change needs. Those rules change often, and every tool that runs checks should apply the same version of them. With Fabric, one machine publishes the rules as a sealed Module Federation release. Your program loads the exact release you pinned, asks it which checks a list of changed paths needs, and runs those checks in Linux guests that you place yourself.

The [consumer](../../demos/consumer/checks.mjs) uses two of this repository's own checks. Read the [policy](../../demos/consumer/check-policy.mjs) to see which paths select each check.

## Run the demo

Run this in a [built Fabric checkout](../reference.md#build-from-source).

```sh
node demos/consumer/checks.mjs
```

The demo creates two temporary providers on your computer and removes their Fabric homes at exit. Only `fleet-2` publishes `repo.checks`. The consumer fetches it once and tries two example change lists. It prints the release digest, then the selections and the providers that ran them.

```text
native/span/test/two-host/fd0-kind.sh => stdin
PASS stdin on fleet-1 (native-vm)
packages/client/src/span.ts => stdin, relay
PASS stdin on fleet-1 (native-vm)
PASS relay on fleet-2 (native-vm)
```

The final two checks can finish in either order. With Wasm guests the backend reads `wasm`. The example takes paths as input and leaves your Git checkout alone.

| Changed path | `select` returns |
|---|---|
| `native/span/test/two-host/fd0-kind.sh` | `["stdin"]` |
| `scripts/measure-span/relay/producer.sh` | `["relay"]` |
| `packages/client/src/span.ts`, or any path it does not recognise | `["stdin", "relay"]` |

The `stdin` check runs `fd0-kind.sh` in a guest on `fleet-1` and verifies that `/dev/null` and a drained pipe both reach the probe as EOF. The `relay` check runs `producer.sh` in a guest on `fleet-2` and verifies the digest of the data it produces. Pass a single path to select only the relay check.

```sh
node demos/consumer/checks.mjs scripts/measure-span/relay/producer.sh
```

The demo uses the checkout's existing dependencies and stock Linux guests. It needs no GitHub access.

## What the consumer does

For a pull request, get paths from Git at the repository root. Set `BASE` to a comparison ref such as `origin/main`. The three dots select committed changes since the merge base. Disabling rename detection includes both the old path and the new one. A missing base stops the command.

```js
import { execFileSync } from "node:child_process";

const base = process.env.BASE || "origin/main";
const diff = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", "--end-of-options", `${base}...HEAD`, "--"], { encoding: "utf8" });
const changedPaths = diff.split("\0").filter(Boolean);
if (!changedPaths.length) throw new Error("No committed changes to check");
```

To check local edits to tracked files, use `"HEAD"` in place of the three-dot range. Neither form includes untracked files. The paths stay on the consumer when it calls the demo policy.

Given those paths, a Fabric home, a trusted publisher ID and digest, the consumer can ask for the policy by name.

```js
import { createFabric } from "@fabric/cli/sdk";

await using fabric = createFabric({ home, releases: { pins: [{ publisher, artifactManifest }] } });
const { module: policy, origin } = await fabric.capabilities.load("repo.checks", 1, { from: "fleet-2" });
const ids = policy.select(changedPaths);
```

The SDK checks current membership and the release pin. The consumer loads the verified JavaScript into its own Node process. It never imports the policy from its local source tree. The policy returns check IDs. The consumer rejects unknown IDs before submitting work.

The consumer chooses which scripts and arguments correspond to those IDs. For example, this runs the relay check on any eligible provider. Run it from the Fabric checkout with the client above.

```js
import { readFile } from "node:fs/promises";

if (ids.includes("relay")) {
    const stdin = await readFile("scripts/measure-span/relay/producer.sh");
    const args = ["-s", "--", "stream", "digest", "probe", "4096", "512"];
    const result = await fabric.run("sh", args, { project: false, placement: "fleet", stdin });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString() || result.diagnostics);
    const job = await fabric.inspect(result.id);
    console.log(origin.providerName, job.receipt.provider.name, result.stdout.toString());
}
```

The first name identifies the provider that served the policy. The second identifies the provider that ran the check. They can differ. `project: false` keeps the repository off the guest. Only the selected script goes over stdin. The demo also computes the expected digest independently and checks it against the guest's output.

## When sharing a policy helps

Use a published release when several agents, CI runners or editors need the same rules but ship on different schedules. You can change the approved digest without rebuilding each consumer or adding a dependency to every project. Keep a normal dependency when the rules should change with a project's lockfile. If you already know the command you want, use [`fabric run`](../project-commands.md) directly.

## Run it on two machines

Machine A publishes the policy. Machine B loads it and submits the checks. Start with [paired machines](../setup.md#find-a-machine-on-the-lan) and built Fabric checkouts. Use the same Fabric home as the provider on each machine.

1. **Build the release on A.** Choose a new directory. The [builder](../../demos/consumer/check-release.mjs) refuses to replace an existing directory.

   ```sh
   node demos/consumer/check-release.mjs "$HOME/repo-checks-v1"
   ```

   The last line gives you `publisher` and `artifactManifest`. The builder bundles `./checks` with Rsbuild, then calls `sealRelease` with the mapping `"repo.checks": { expose: "./checks", contract: 1 }`. The digest covers the artifact manifest. It is not a publisher signature.

2. **Serve the release on A.** Add the directory to A's provider startup command. Preserve its other settings. For a member with saved enrollment, use the following form.

   ```sh
   fabric join --publish-release "$HOME/repo-checks-v1"
   ```

   Use `fabric up` on a seed. For a first join include `--invite-file INVITE`. Every enrolled member can read the files in the sealed release. Keep private files out of the build directory.

3. **Pin the release on B.** Transfer the two values from step 1 through a trusted channel such as a reviewed commit. Run `fabric status` on B to find the provider name. Supply that name and the trusted values for the three variables below.

   ```sh
   node demos/consumer/checks.mjs --from "$PROVIDER" "$PUBLISHER" "$DIGEST" scripts/measure-span/relay/producer.sh
   ```

   Expect a `Loaded ./checks` line with A's name and the pinned digest, then `PASS relay` with the executing provider. The `--from` path uses your running fleet. It skips the demo's build and enrollment steps and lets Fabric choose a guest with capacity.

4. **Adapt it to your repo.** Replace `select` with your package graph and pass paths from the diff you want to check. Keep each command and its placement in the consumer. Change the contract version if the inputs or outputs change incompatibly. For checks that need a checkout, [review the project mount](../project-commands.md) or use [a separate guest with private writes](../environments.md#run-checks-while-a-shell-is-open).

## Receive results

Each `fabric.run` result has the exit code, captured output and a job ID. To start every selected check before waiting, use `fabric.submit`. It returns a submission at once, and its `id` is a promise that resolves to the job ID once the CLI records the job, or when the job ends without a record. `fabric.jobs()`, `fabric.inspect(id)` and `fabric.logs(id)` read the same history as the CLI. Store `origin.artifactManifest` with the results, so a later reader knows which policy chose them. [SDK reference](../sdk.md#submit-and-follow-a-job)

## Trust, caching and revocation

A pin grants the release full authority in your Node process. Its code can read your files, use your Fabric home and start jobs as you. Pin only code you would accept into your own repository. The consumer's ID table catches policy mistakes such as a misspelled or retired ID. It is not a security boundary against a hostile release.

The SDK stores verified files in `release-cache` inside your Fabric home, or in `releases.cache`. A client can reuse an already loaded module. The SDK still checks for a current advertisement, so the cache alone cannot serve an offline load.

A new release has a new digest and needs a new pin. Until you add it, consumers keep loading the release they pinned, as long as a provider still advertises it. Each load checks current membership and advertisements before reusing a loaded module, so loads fail once the provider stops publishing the release or leaves the fleet. To stop future loads, remove its pin and recreate the clients. Stop any running process that must no longer have the code. Withdrawing an advertisement cannot unload JavaScript that a consumer already holds.

[Load a capability through the SDK](../federated-control.md#load-a-capability-through-the-sdk) covers loading in detail, and [Use code another machine publishes](../module-federation.md) walks through the release flow.

## When the code must keep state

This page loads a pure function into the consumer's process. When the code must keep running on the publisher, for example a service that holds a GPU and a loaded model between calls, see [the peer demo](../../demos/consumer/peer.mjs) and [Keep service state across calls](application-services.md).
