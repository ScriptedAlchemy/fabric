import { lstatSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { field } from "@fabric/contract/wire";
import { fabricHome, privateDirectory, privateWrite } from "@fabric/provider/provider-identity";
import { duration, UsageError } from "./usage.ts";

const stateFile = "quiet-until";
const usage = "Use fabric quiet with a positive duration (for example, 30m), status, or off.";
const timestampSize = new Date(0).toISOString().length;
const unreadable = Object.freeze({
  reason: "Cannot read private quiet state. New jobs are paused. Run fabric quiet off to clear it.",
  invalid: true,
});

export function quietState(home: string) {
  const file = join(home, stateFile);
  try {
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info) return;
    if (!info.isFile() || (info.mode & 0o077) || info.size !== timestampSize) return unreadable;
    const until = readFileSync(file, "utf8");
    const expiry = Date.parse(until);
    if (!Number.isFinite(expiry) || new Date(expiry).toISOString() !== until) return unreadable;
    if (expiry > Date.now()) return { reason: `This provider is quiet until ${until}`, invalid: false };
  } catch (error) {
    if (field(error, "code") !== "ENOENT") return unreadable;
  }
}

export async function quietCommand(args: string[]): Promise<number> {
  const [action = "status"] = args;
  if (args.length > 1) throw new UsageError(usage);
  const home = fabricHome();
  const file = join(home, stateFile);
  if (action === "off") {
    await rm(file, { force: true });
  } else if (action !== "status") {
    let ms: number;
    try { ms = duration("quiet", action); }
    catch { throw new UsageError(usage); }
    await privateDirectory(home);
    await privateWrite(file, new Date(Date.now() + ms).toISOString());
  }
  const state = quietState(home);
  if (state?.invalid) throw new Error(state.reason);
  console.log(state ? `${state.reason}. Existing jobs continue.` : "Quiet mode is off.");
  return 0;
}
