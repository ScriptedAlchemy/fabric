// Launch one two-host fabric trial from a management machine.
//   node lab/scripts/fabric-launch.mjs --primary CMD --secondary CMD \
//     --primary-stage DIR --secondary-stage DIR --spec trial.json [--out results.jsonl] [--logs DIR]
//     [--program lab/demos/fabric/lend.mjs]
// CMD runs one shell command on that host (for example an SSH wrapper). SSH
// carries only process launch, RDMA queue coordinates and these logs. Guest
// control and paging use one verbs queue pair each between the link addresses.
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, createWriteStream, mkdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { isSparkPair, sparkTrialShape } from "../demos/fabric/spark-cpus.mjs";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: {
  primary: { type: "string" }, secondary: { type: "string" },
  "primary-stage": { type: "string" }, "secondary-stage": { type: "string" },
  spec: { type: "string" }, out: { type: "string" }, logs: { type: "string", default: "fabric-logs" },
  timeout: { type: "string", default: "3600" },
  program: { type: "string", default: "lab/demos/fabric/host.mjs" },
} });
for (const key of ["primary", "secondary", "primary-stage", "secondary-stage", "spec"]) {
  if (!values[key]) throw new Error(`Missing --${key}`);
}
const spec = JSON.parse(readFileSync(values.spec, "utf8"));
const quote = value => `'${String(value).replace(/'/g, "'\\''")}'`;

function run(host, command) {
  return execFileSync(values[host], [command], { encoding: "utf8" }).trim();
}

const roles = ["secondary", "primary"];
const program = basename(values.program);
const probeHosts = ["host.mjs", "guest-pair.mjs"].includes(program);
const fixedPair = ["two-spark-direct-comparison.mjs", "gzip-page-traffic.mjs"].includes(program);
const trialHosts = probeHosts ? roles.map(role => {
  const probe = "import {trialHost} from './lab/demos/fabric/trial-host.mjs'; console.log(JSON.stringify(await trialHost()))";
  return JSON.parse(run(role, `cd ${quote(values[role + "-stage"])} && bin/node --input-type=module -e ${quote(probe)}`));
}) : undefined;
const pair = fixedPair || (trialHosts && isSparkPair(trialHosts));
const specs = Object.fromEntries(roles.map(role => {
  const hostSpec = { ...spec, ...spec[role], transport: { ...spec.transport, ...spec[role]?.transport }, trialHosts };
  if (pair) Object.assign(hostSpec, sparkTrialShape(hostSpec));
  delete hostSpec.primary;
  delete hostSpec.secondary;
  return [role, hostSpec];
}));
mkdirSync(values.logs, { recursive: true });
const children = new Map();
const relayed = { secondary: [], primary: [] };
let failed = false;

function stopAll() {
  for (const child of children.values()) if (child.exitCode === null) child.kill("SIGTERM");
}

const exits = roles.map(role => {
  const stage = values[`${role}-stage`];
  const directory = run(role, `mkdir -m 700 -p ${quote(stage + "/runs")} && mktemp -d ${quote(`${stage}/runs/${spec.trial}.XXXXXX`)}`);
  const hostSpec = specs[role];
  hostSpec.transport.directory = directory;
  const encoded = Buffer.from(JSON.stringify(hostSpec)).toString("base64");
  const command = `cd ${quote(stage)} && exec timeout -k 10 ${Number(values.timeout)} bin/node ${quote(values.program)} ${role} ${encoded}`;
  const child = spawn(values[role], [command], { stdio: ["pipe", "pipe", "pipe"] });
  children.set(role, child);
  child.stderr.pipe(createWriteStream(join(values.logs, `${spec.trial}.${role}.log`)));
  createInterface({ input: child.stdout }).on("line", line => {
    if (line.startsWith("FABRIC-RDMA ")) {
      const message = line.slice(12);
      const other = children.get(role === "primary" ? "secondary" : "primary");
      relayed[role].push(JSON.parse(message).channel);
      other.stdin.write(message + "\n");
    } else if (line.startsWith("RESULT ")) {
      if (values.out) appendFileSync(values.out, line.slice(7) + "\n");
      const result = JSON.parse(line.slice(7));
      console.log(`[${spec.trial}] ${role} ${result.phase}${result.wallMs ? ` ${(result.wallMs / 1000).toFixed(1)} s` : ""}`);
    } else console.log(`[${spec.trial}] ${role}: ${line}`);
  });
  return new Promise(resolve => child.on("exit", code => {
    if (code !== 0 && !failed) {
      failed = true;
      console.error(`[${spec.trial}] ${role} exited with ${code}; see ${join(values.logs, `${spec.trial}.${role}.log`)}`);
      stopAll();
    }
    resolve(code);
  }));
});

const codes = await Promise.all(exits);
console.log(`[${spec.trial}] relayed coordinates: primary ${relayed.primary.join(",")} secondary ${relayed.secondary.join(",")}`);
process.exitCode = codes.every(code => code === 0) ? 0 : 1;
