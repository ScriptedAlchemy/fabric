# Call a host function from Linux

A Linux program can ask a Mac to build for iOS while the rest of the program stays in its VM. The owner of the command picks the function before launch. It can run in the owner's Node process or call a service on a different enrolled machine. The Mac can be outside the Span.

```text
Linux command ── request on stdout ──► owner ── approved function ──► Mac
              ◄── reply on stdin ─────       ◄── result ───────────
```

Guest placement and access to host tools are independent. [Placing Linux on a Mac](placement.md#requirement-terms) still gives the program a Linux kernel. A [host workspace](placement.md#run-macos-tools-or-cuda-on-a-host) gives an approved caller a shell on the provider. When all a program needs is one build, grant that function to one command.

## Try the iOS build

Use a built checkout with a running [enrollment](operators/providers.md). The [demo](../demos/services/ios-build.mjs) needs Xcode with the iPhoneOS SDK on the builder and a native ARM64 VM on each guest provider. On a Mac that submits the job, replace `alpha` with your guest provider.

```sh
node demos/services/ios-build.mjs --local alpha
```

To build on a separate Mac, use the same demo file on both machines. Find each provider's full `SHA256:…` ID with `fabric status --json`. On the Mac, set `FABRIC_IOS_CALLER` to the **submitting provider's ID** and include the following option when starting its dedicated provider. For instance, when joining with a fresh invite, run

```sh
FABRIC_IOS_CALLER="$SUBMITTER_ID" fabric join --name builder --invite-file lab.invite \
  --application-host "$PWD/demos/services/ios-build.mjs"
```

The Mac grants the submitting provider access to the entire [application host](operators/application-services.md#call-a-service-on-an-enrolled-provider). This demo host serves only the fixed build. Its service checks the demo file digest and contract version. On the submitting machine, set `MAC_ID` to the builder's ID. Pick one guest provider for a VM, or give several for a Span.

```sh
node demos/services/ios-build.mjs "$MAC_ID" alpha beta
```

The guest requests `demo.apple.build(null)`. The Mac compiles a fixed C program with `xcrun`, checks the Mach-O platform with `vtool` and removes the temporary directory. The owner hashes the returned bytes. Linux decodes the executable into a temporary file. With two or more guests, the origin sends `sha256sum` to another member and checks its process receipt. With one guest, that guest hashes the file. The demo requires a matching digest, a successful command and a clean native session report. This proves compilation and transfer of a small unsigned executable. It does not package, sign or launch an app.

## Grant a function to one command

Use [a reusable session](sdk.md#task-maps-and-reusable-sessions). The following example needs only the stock guest shell. It asks for the platform of the machine running the SDK.

```ts
import { capability, Null, runWithHostCalls, String as Text, unary } from "@fabric/application";
import { createFabric } from "@fabric/cli/sdk";

const Tools = capability("example.tools", 1, { platform: unary(Null, Text) });
await using fabric = createFabric();
await using session = await fabric.session({ providers: ["alpha"], network: "isolated" });
const command = `echo '{"schema":1,"id":"1","operation":"invoke","name":"example.tools","verb":"platform","input":null}'
IFS= read -r reply
echo "$reply" >&2`;
const result = await runWithHostCalls(session, "/bin/sh", ["-ec", command], {
  contract: Tools,
  calls: { platform: () => process.platform },
});
console.log(result.exitCode, result.stderr);
```

For a [peer service](sdk.md#keep-a-service-on-an-enrolled-provider) with that contract, bind `calls: { platform: service.platform }` instead. The owner checks the provider, release and contract when opening the service and keeps that handle alive for the command. The guest sees neither enrollment keys nor service management methods. The next `session.run()` has no host functions.

## Protocol and lifetime

- Reserve stdout for requests and stdin for replies. Use stderr for diagnostics. Treat every process that can write the command's stdout as a holder of its grants. Keep unrelated child output off that stream. The request and reply loop runs on the origin because [Span keeps live stdin local](span.md#where-a-process-runs).
- Send one UTF-8 JSON line per call and flush it. Use the [application request](../packages/contract/src/application.ts) with operation `invoke`, the contract ID as `name`, and consecutive string IDs starting at `"1"`. Wait for the matching reply before writing again. Each line can contain at most 64 KiB before the newline.
- A successful reply looks like `{"schema":1,"id":"1","ok":true,"result":"darwin"}`. Check `ok` in the guest. An ungranted function, invalid input, handler failure or invalid output returns the same generic error. Malformed frames, concurrent requests, repeated IDs and excess calls stop the command.
- The owner supplies a subset of the contract's unary verbs. Fabric captures those functions at submission and checks both input and output. `maxCalls` defaults to one attempted call. Raising it allows repeated calls to any granted verb. `timeoutMs` defaults to 30 seconds for the whole command, including queueing. A peer has its own request deadline.
- Pass the handler's `{ signal }` to the underlying operation. Cancellation, timeout or command exit revokes the grant and signals pending work. Fabric discards late replies. It cannot force a callback to stop or undo an external effect. A missing reply leaves the outcome uncertain. Fabric never retries the call. A guest exit code describes the guest alone.

## Building a project

Treat the project itself as executable input. A build phase can run a script on the Mac even if every compiler argument is fixed. For a real project, bind the builder to reviewed source and a fixed scheme. Have it check the expected revision, run in a private build directory and publish only declared outputs. Return a digest and a reference to an independently granted artifact for large files. Keep signing and device access behind separate approvals. The demo accepts no guest paths, source, command lines or credentials.
