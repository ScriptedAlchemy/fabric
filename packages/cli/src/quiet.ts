import { lstatSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { providerUpdateTerminal } from "@fabric/contract/update";
import { field } from "@fabric/contract/wire";
import { fabricHome, privateDirectory, privateWrite } from "@fabric/provider/provider-identity";
import { savedState } from "@fabric/provider/saved-state";
import { duration, UsageError } from "./usage.ts";

const stateFile = "quiet-until";
export const updateQuietFile = "update-quiet-until";
const usage = "Use fabric quiet with a positive duration (for example, 30m), status, or off.";
const timestampSize = new Date(0).toISOString().length;
const unreadableUpdate = { invalid: true, reason: "Cannot read the fleet update quiet state. New jobs are paused." };
const unreadable = Object.freeze({
  reason: "Cannot read private quiet state. New jobs are paused. Run fabric quiet off to clear it.",
  invalid: true,
});

function quietDeadline(file: string) {
  try {
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info) return;
    if (!info.isFile() || (info.mode & 0o077) || info.size !== timestampSize) return null;
    const until = readFileSync(file, "utf8");
    const expiry = Date.parse(until);
    if (!Number.isFinite(expiry) || new Date(expiry).toISOString() !== until) return null;
    return expiry;
  } catch (error) {
    if (field(error, "code") !== "ENOENT") return null;
  }
}

export function quietState(home: string) {
  const manual = quietDeadline(join(home, stateFile));
  if (manual === null) return unreadable;
  const update = quietDeadline(join(home, updateQuietFile));
  if (update === null) return unreadableUpdate;
  const expiry = Math.max(manual ?? 0, update ?? 0);
  if (expiry > Date.now()) return { reason: `This provider is quiet until ${new Date(expiry).toISOString()}`, invalid: false };
  if (update !== undefined) {
    // An expired pause can release a replacement provider, never the one waiting to be restarted.
    try {
      const state = savedState.update.parse(readFileSync(join(home, savedState.update.file)));
      if (state.provider === process.pid && !providerUpdateTerminal.has(state.phase)) {
        return { reason: "This provider is quiet for a fleet update", invalid: false };
      }
    } catch (error) {
      if (field(error, "code") !== "ENOENT") return unreadableUpdate;
    }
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
