// The Node half of the consumer, built by Rsbuild with a compile-time import.
import { connect, run } from "unkernel_remote/machine";

const summary = ({ stdout, exitCode, placement, timing, provider }) => ({ stdout, exitCode, placement, timing, provider });
const results = { here: summary(await run("sh", ["-c", "uname -m; grep -c processor /proc/cpuinfo"], { cpus: 2 })) };
const { FABRIC_PROVIDER: url, FABRIC_TOKEN: token, FABRIC_HOSTS: hosts = "1" } = process.env;
if (url && token) {
  results.provider = summary(await connect(url, { token }).run("sh", ["-c", "uname -m; grep -c processor /proc/cpuinfo"],
    { hosts: hosts === "auto" ? hosts : Number(hosts) }));
}
console.log(JSON.stringify(results));
process.exit(0);
