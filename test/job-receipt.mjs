import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mainModule as bin } from "../packages/cli/src/build-dir.ts";

const exitLine = /(?:^|\n)fabric: [^\n]+ · fabric explain ([0-9a-f]{8})\n$/;

/** The job ID prefix on the exit line that ends every fabric run and span. */
export function exitLineJob(stderr) {
  return exitLine.exec(stderr)?.[1] ?? assert.fail(`no exit line in ${stderr}`);
}

/** The JSON receipt of the run whose stderr this is, read from the job history in `home`. */
export function jobReceipt(home, stderr) {
  const stdout = execFileSync(process.execPath, [bin, "inspect", exitLineJob(stderr), "--json"],
    { encoding: "utf8", env: { ...process.env, FABRIC_HOME: home } });
  return JSON.parse(stdout).receipt ?? assert.fail(`no receipt in ${stdout}`);
}

/** The receipt of a run that may have ended before it had one, or undefined. */
export function optionalJobReceipt(home, stderr) {
  const id = exitLine.exec(stderr)?.[1];
  if (!id) return;
  const stdout = execFileSync(process.execPath, [bin, "inspect", id, "--json"], { encoding: "utf8", env: { ...process.env, FABRIC_HOME: home } });
  return JSON.parse(stdout).receipt;
}
