// The Node half of the consumer, built by Rsbuild with a compile-time import.
import { run } from "unkernel_remote/machine";

const summary = ({ stdout, exitCode, placement, timing }) => ({ stdout, exitCode, placement, timing });
const results = { here: summary(await run("sh", ["-c", "uname -m; grep -c processor /proc/cpuinfo"], { cpus: 2 })) };
console.log(JSON.stringify(results));
process.exit(0);
