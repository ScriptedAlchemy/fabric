// A Node program that opens a span through the Fabric remote, runs one command whose processes spread across its
// members, runs a second command on the same booted guests and reports what each member ran.
//   FABRIC_HOME=/path/to/a/running/provider node span.mjs http://127.0.0.1:41235/node/mf-manifest.json
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createInstance } from "@module-federation/runtime";
import { nodeRemotes } from "@fabric/client/node-remotes";

const source = process.argv[2];
if (!source) throw new Error("Usage: node span.mjs /path/or/url/of/node/mf-manifest.json");
const entry = URL.canParse(source) ? source : pathToFileURL(resolve(source)).href;
const federation = createInstance({ name: "fabric_span_demo", plugins: [nodeRemotes()],
  remotes: [{ name: "unkernel_remote", entry, type: "script" }] });
const { openSpan } = await federation.loadRemote("unkernel_remote/span");

const jobs = Number(process.env.JOBS ?? 40);
const bytes = Number(process.env.JOB_MIB ?? 4) * 2 ** 20;
// Each job is its own process. The origin keeps them while it has a free vCPU and starts the rest on another member.
const script = `i=1
while [ "$i" -le "$1" ]; do
  /bin/sh -ec 'sum=$({ echo "$1"; head -c "$2" /dev/zero; } | sha256sum); echo "$1 \${sum%% *}"' job "$i" "$2" &
  i=$((i + 1))
done
wait`;

await using span = await openSpan({
  ...(process.env.PROVIDERS && { providers: process.env.PROVIDERS.split(",") }),
  ...(process.env.BACKEND && { backend: process.env.BACKEND }),
  cpus: Number(process.env.SPAN_CPUS ?? 5), memoryMiB: 1024,
});
console.log(`span: ${span.members.map(({ provider, cpus, arch, kernel }) => `${provider.name} ${cpus} vCPUs ${arch} Linux ${kernel}`).join(", ")}`);

const hashed = await span.run("/bin/sh", ["-ec", script, "hash", String(jobs), String(bytes)]);
if (hashed.exitCode !== 0) throw new Error(`The hash command ended with ${JSON.stringify(hashed)}`);
const zeros = Buffer.alloc(bytes);
const digests = new Map(hashed.stdout.trim().split("\n").map(line => line.split(" ")));
for (let job = 1; job <= jobs; job++) {
  const expected = createHash("sha256").update(`${job}\n`).update(zeros).digest("hex");
  if (digests.get(String(job)) !== expected) throw new Error(`Job ${job} printed ${digests.get(String(job))}, expected ${expected}`);
}
// The span records the command's root and every process it started on another member.
const origin = span.members[0].provider.name;
const placed = Object.groupBy(hashed.processes.filter(record => record.provider.name !== origin), record => record.provider.name);
console.log(`${jobs} digests verified; jobs started on other members: ${Object.entries(placed).map(([name, records]) => `${name} ${records.length}`).join(", ") || "none"}`);

const again = await span.run("/bin/sh", ["-c", "grep -c ^processor /proc/cpuinfo; uname -m"]);
console.log(`second command on the same guests: ${again.stdout.trim().replace("\n", " vCPUs, ")}`);

const report = await span.close();
console.log(`report: ${JSON.stringify(report.members.map(({ provider, backend, processes, cpuMs }) =>
  ({ provider: provider.name, backend: backend?.kind, processes, cpuMs: Math.round(cpuMs ?? 0) })))}`);
