// Preloaded into every provider a test starts, through NODE_OPTIONS from test/private-home.mjs.
// A provider pauses admission while its host is under pressure, so a busy test machine could refuse
// any job a test submits. This replaces only what the pressure probe reads with an idle host.
// packages/cli/test/host-pressure.test.mjs covers the probe and its limits with stated samples.
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { promisify } from "node:util";

// The Fabric service runs its recorded `up` or `join` through `service run`.
if (/^(up|join|service run)\b/.test(process.argv.slice(2, 4).join(" "))) {
  const { cpus } = os;
  os.cpus = () => cpus().map(cpu => ({ ...cpu, times: { user: 0, nice: 0, sys: 0, irq: 0, idle: performance.now() } }));

  const files = new Map([["/proc/pressure/memory", "some avg10=0.00\n"], ["/proc/vmstat", "pswpout 0\n"]]);
  const { readFileSync } = fs;
  fs.readFileSync = (path, ...rest) => files.get(path) ?? readFileSync(path, ...rest);

  const commands = new Map([["/usr/sbin/sysctl -n kern.memorystatus_vm_pressure_level", "1\n"], ["/usr/bin/vm_stat", "Swapouts: 0.\n"]]);
  const { execFile } = childProcess;
  const run = promisify(execFile);
  childProcess.execFile = Object.assign((...args) => execFile(...args), {
    [promisify.custom](path, args, ...rest) {
      const stdout = Array.isArray(args) ? commands.get([path, ...args].join(" ")) : undefined;
      return stdout === undefined ? run(path, args, ...rest) : Promise.resolve({ stdout, stderr: "" });
    },
  });
  syncBuiltinESMExports();
}
