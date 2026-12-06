// "Just import, compute." The machine comes from the federated remote; run()
// boots a guest in this tab, runs one command and releases it.
import { capabilities, run } from "unkernel_remote/machine";

const output = document.createElement("pre");
document.body.append(output);
const show = (label, value) => { output.textContent += `${label} ${JSON.stringify(value, null, 1)}\n`; };
const summary = ({ stdout, exitCode, placement, timing }) => ({ stdout, exitCode, placement, timing });
window.fabricResults = {};

async function main() {
  show("capabilities", await capabilities());
  const here = await run("sh", ["-c", "uname -m; grep -c processor /proc/cpuinfo"], { cpus: 2, memoryMiB: 256 });
  show("here", summary(here));
  window.fabricResults.here = summary(here);
}

main().then(() => { window.fabricResults.done = true; }, error => {
  window.fabricResults.error = { name: error.name, message: error.message, capability: error.capability };
  show("error", window.fabricResults.error);
});
