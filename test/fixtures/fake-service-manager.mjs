// Stands in for systemctl, launchctl and systemd-run. It starts the provider the Fabric service record describes,
// restarts it on request and runs a transient unit as a detached process.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [tool, ...args] = process.argv.slice(2);
const state = process.env.FAKE_SERVICE_STATE;
const recordPath = process.env.FAKE_SERVICE_RECORD;
const pidFile = join(state, "provider.pid");
appendFileSync(join(state, "calls.log"), `${tool} ${args.join(" ")}\n`);

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function stop() {
  if (!existsSync(pidFile)) return;
  const pid = Number(readFileSync(pidFile, "utf8"));
  if (!alive(pid)) return;
  process.kill(pid, "SIGTERM");
  for (let waited = 0; alive(pid) && waited < 15_000; waited += 50) await delay(50);
  if (alive(pid)) process.kill(pid, "SIGKILL");
}

function start() {
  const record = JSON.parse(readFileSync(recordPath, "utf8"));
  const log = openSync(join(state, "provider.log"), "a");
  const child = spawn(record.execPath, [record.cli, "service", "run", "--record", recordPath], {
    detached: true, stdio: ["ignore", log, log], cwd: record.cwd, env: { ...process.env, FABRIC_HOME: record.home },
  });
  child.unref();
  writeFileSync(pidFile, String(child.pid));
}

switch (tool) {
  case "systemctl":
    if (args.includes("restart")) { await stop(); start(); }
    else if (args.includes("--property=MainPID")) process.stdout.write(`${existsSync(pidFile) ? readFileSync(pidFile, "utf8") : 0}\n`);
    else if (args.includes("--property=LoadState")) process.stdout.write("loaded\n");
    break;
  case "launchctl":
    if (args[0] === "bootout") await stop();
    else if (args[0] === "bootstrap") start();
    break;
  case "systemd-run": {
    const at = args.indexOf("--");
    const env = Object.fromEntries(args.slice(0, at).filter(arg => arg.startsWith("--setenv=")).map(arg => {
      const [key, ...value] = arg.slice("--setenv=".length).split("=");
      return [key, value.join("=")];
    }));
    const log = openSync(join(state, "helper.log"), "a");
    const [command, ...rest] = args.slice(at + 1);
    spawn(command, rest, { detached: true, stdio: ["ignore", log, log], env: { ...process.env, ...env } }).unref();
    break;
  }
  case "start": start(); break;
  case "stop": await stop(); break;
  default: process.exitCode = 2;
}
