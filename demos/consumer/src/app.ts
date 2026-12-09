// "Just import, compute." The machine comes from the federated remote; run()
// boots a guest in this tab, runs one command and releases it.
import { capabilities, run } from "unkernel_remote/machine";

const output = document.createElement("pre");
document.body.append(output);
const show = (label: string, value: unknown) => { output.textContent += `${label} ${JSON.stringify(value, null, 1)}\n`; };
const summary = ({ stdout, exitCode, placement, timing }: Awaited<ReturnType<typeof run>>) => ({ stdout, exitCode, placement, timing });
const fabricResults: { here?: ReturnType<typeof summary>; done?: true; error?: unknown } = {};
Object.assign(window, { fabricResults });

async function main() {
  show("capabilities", await capabilities());
  const here = summary(await run("sh", ["-c", "uname -m; grep -c processor /proc/cpuinfo"], { cpus: 2, memoryMiB: 256 }));
  show("here", here);
  fabricResults.here = here;
}

main().then(() => { fabricResults.done = true; }, error => {
  fabricResults.error = { name: error.name, message: error.message, capability: error.capability };
  show("error", fabricResults.error);
});
