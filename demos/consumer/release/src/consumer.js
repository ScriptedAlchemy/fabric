import { readFile } from "node:fs/promises";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createInstance } from "@module-federation/enhanced/runtime";
import { fabricRemotes } from "@fabric/client/release/remotes";

const config = JSON.parse(await readFile(process.env.FABRIC_RELEASE_CONFIG, "utf8"));
const gate = fabricRemotes({
  cache: config.cache,
  pins: config.pins,
  contracts: config.contracts,
  unknownContracts: config.unknownContracts,
});
createInstance({ name: "fabric_consumer", remotes: [], plugins: [gate] });

const before = [...(globalThis.__fabricReleaseBoot ?? [])];
await gate.adopt(config.releaseA);
const afterAdopt = [...(globalThis.__fabricReleaseBoot ?? [])];
const uname = { capability: "fabric.run", verb: "run", input: { command: "uname", args: ["-sm"] } };
const first = await gate.submit({ ...uname, release: config.digestA });
let settled = false;
const queued = gate.submit({ capability: "acme.snapshots", verb: "create", input: { name: "guest-7" } }).then((result) => {
  settled = true;
  return result;
});
await nextTurn();
if (settled) throw new Error("The queued snapshot job ran before release B was adopted");
await gate.adopt(config.releaseB);
const second = await queued;
const again = await gate.submit({ ...uname, release: config.digestA });
const onB = await gate.submit({ ...uname, release: config.digestB });
console.log(JSON.stringify({
  runtime: config.runtime,
  before,
  afterAdopt,
  boot: globalThis.__fabricReleaseBoot ?? [],
  first,
  second,
  again,
  onB,
}));
