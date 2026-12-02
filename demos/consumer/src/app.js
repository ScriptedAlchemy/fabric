// "Just import, compute." The machine comes from the federated remote; run()
// boots a guest in this tab, runs one command and releases it. connect() names
// an execution provider explicitly; nothing runs on a server otherwise.
import { capabilities, connect, run } from "unkernel_remote/machine";

const params = new URLSearchParams(location.search);
// The token stays in the fragment, which browsers never send to servers.
const token = new URLSearchParams(location.hash.slice(1)).get("token");
const output = document.createElement("pre");
document.body.append(output);
const show = (label, value) => { output.textContent += `${label} ${JSON.stringify(value, null, 1)}\n`; };
const summary = ({ stdout, exitCode, placement, timing, provider }) => ({ stdout, exitCode, placement, timing, provider });
window.fabricResults = {};

async function main() {
  show("capabilities", await capabilities());
  const here = await run("sh", ["-c", "uname -m; grep -c processor /proc/cpuinfo"], { cpus: 2, memoryMiB: 256 });
  show("here", summary(here));
  window.fabricResults.here = summary(here);

  const providerUrl = params.get("provider");
  if (!providerUrl || !token) return;
  const provider = connect(providerUrl, { token });
  const hosts = params.get("hosts") === "auto" || !params.get("hosts") ? "auto" : Number(params.get("hosts"));
  const there = await provider.run("sh", ["-c", "uname -m; grep -c processor /proc/cpuinfo"], {
    // No cpus or memoryMiB: every core the provider places the guest on.
    hosts,
    // The provider says where the job will run, and why, before it boots.
    onEvent: event => event.type === "plan" ? (window.fabricResults.plan = event.plan, show("plan", event.plan)) : show("event", event.type) });
  show("provider", summary(there));
  window.fabricResults.provider = summary(there);

  // Cancelling a job releases its guest on the provider.
  const controller = new AbortController();
  const slow = provider.run("sleep", ["60"], { signal: controller.signal });
  setTimeout(() => controller.abort(), 1500);
  window.fabricResults.cancelled = await slow.then(() => "not cancelled", error => error.name);
  window.fabricResults.activeAfterCancel = await new Promise(resolve => setTimeout(resolve, 1000))
    .then(() => provider.capabilities()).then(caps => caps.active);
  show("cancelled", window.fabricResults.cancelled);
}

main().then(() => { window.fabricResults.done = true; }, error => {
  window.fabricResults.error = { name: error.name, message: error.message, capability: error.capability };
  show("error", window.fabricResults.error);
});
