// A submitter of one standing job, for a test to kill. Arguments: its Fabric home and the root archive.
import { openFleet } from "../../packages/cli/src/fleet.ts";

const [home, archive] = process.argv.slice(2);
const signal = new AbortController().signal;
const fleet = await openFleet({ home, signal, roots: true });
await fleet.attach({ archive });
await fleet.schedule({ command: ["sh", "-c", "echo up; sleep 1000"], size: { cpus: 1, memoryMiB: 256 }, user: "dev", standing: "example" },
  { signal, onEvent: event => { if (event.type === "output") process.stdout.write("up\n"); } });
