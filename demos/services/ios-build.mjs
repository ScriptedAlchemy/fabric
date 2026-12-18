import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { hash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { capability, createLocalApplicationHost, expose, Null, runWithHostCalls, String as Text, struct, unary } from "@fabric/application";
import { parseProviderId } from "@fabric/contract";
import { createFabric } from "@fabric/cli/sdk";

const Apple = capability("demo.apple", 1, {
  build: unary(Null, struct({ sdk: Text, binary: Text })),
});
const execute = promisify(execFile);
const release = hash("sha256", await readFile(import.meta.filename));

async function build(_input, { signal }) {
  const dir = await mkdtemp(join(tmpdir(), "fabric-ios-"));
  const tool = async (...args) => (await execute("/usr/bin/xcrun", args, { cwd: dir, signal })).stdout.trim();
  try {
    await writeFile(join(dir, "main.c"), "int main(void) { return 0; }\n");
    const sdk = await tool("--sdk", "iphoneos", "--show-sdk-version");
    await tool("--sdk", "iphoneos", "clang", "-target", "arm64-apple-ios17.0", "main.c", "-Wl,-no_adhoc_codesign", "-o", "app");
    assert.match(await tool("vtool", "-show-build", "app"), /platform\s+IOS\s/);
    const bytes = await readFile(join(dir, "app"));
    return { sdk, binary: bytes.toString("base64") };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const guest = String.raw`
printf '%s\n' '{"schema":1,"id":"1","operation":"invoke","name":"demo.apple","verb":"build","input":null}'
IFS= read -r response
binary=$(printf '%s\n' "$response" | sed -n 's/.*"binary":"\([A-Za-z0-9+/=]*\)".*/\1/p')
test -n "$binary"
app=$(mktemp /tmp/ios.XXXXXXXX)
trap 'rm -f "$app"' EXIT
printf '%s' "$binary" | base64 -d > "$app"
printf '%s ' "$(uname -s)" >&2
FABRIC_SPAN="$1" /bin/sha256sum "$app" </dev/null >&2
`;

export function startPeerApplication() {
  const caller = parseProviderId(process.env.FABRIC_IOS_CALLER);
  if (!caller.ok || process.platform !== "darwin") throw new Error("Set FABRIC_IOS_CALLER to the approved provider ID on a Mac.");
  const service = expose(Apple, () => ({ build }));
  const host = createLocalApplicationHost({
    id: "apple",
    async load(request, context) {
      if (request.capability !== Apple.id || request.contractVersion !== Apple.version || request.release !== release) {
        throw new Error("Expected the same iOS demo on the caller and the Mac.");
      }
      const instance = await service.open(context);
      return { instance, descriptor: Apple.descriptor, contractVersion: Apple.version, release, invoke: instance.invoke, async close() {} };
    },
  });
  return { host, allow: new Set([caller.value]) };
}

if (import.meta.main) {
  const [mac, ...providers] = process.argv.slice(2);
  if (!providers.length || (mac === "--local" ? process.platform !== "darwin" : !parseProviderId(mac).ok)) {
    throw new Error("Usage: node demos/services/ios-build.mjs (--local | MAC_PROVIDER_ID) GUEST_PROVIDER ...");
  }
  await using fabric = createFabric();
  await using owner = mac === "--local" ? undefined : await fabric.services(mac, "apple");
  const builder = owner ? await owner.create({ name: randomUUID(), contract: Apple, release }) : { build };
  await using session = await fabric.session({ providers, network: "isolated", backend: "native-vm" });
  let digest;
  const placement = providers.length > 1 ? "remote" : "local";
  const result = await runWithHostCalls(session, "/bin/sh", ["-ec", guest, "build", placement], {
    contract: Apple,
    calls: {
      async build(input, options) {
        const output = await builder.build(input, options);
        const bytes = Buffer.from(output.binary, "base64");
        digest = hash("sha256", bytes);
        console.log(owner?.provider.name ?? "Local Mac", "built", bytes.length, "bytes for iOS SDK", output.sdk, digest);
        return output;
      },
    },
  });
  assert.equal(result.exitCode, 0, result.error ?? result.stderr);
  assert.ok(digest);
  const [kernel, received] = result.stderr.trim().split(/\s+/);
  assert.equal(kernel, "Linux");
  assert.equal(received, digest);
  const origin = session.members[0].provider;
  const verifier = placement === "local" ? origin : result.processes.find(record =>
    record.provider.id !== origin.id && record.argv0 === "/bin/sha256sum" && record.exit.status === 0)?.provider;
  assert.ok(verifier, "Expected another member to hash the returned executable");
  const report = await session.close();
  assert.equal(report.error, undefined);
  assert.equal(report.members.length, providers.length);
  assert.ok(report.members.every(member => member.backend?.kind === "native-vm"));
  console.log(origin.name, "requested the build and", verifier.name, "verified", received);
}
