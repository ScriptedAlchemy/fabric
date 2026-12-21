import { join } from "node:path";
import { membershipWire } from "@fabric/contract/membership";
import { parseProviderUpdateState } from "@fabric/contract/update";
import { errorMessage } from "@fabric/contract/wire";
import { privateRead } from "./provider-identity.ts";

/**
 * Every JSON file a provider reads from its home when it starts, with the parser that start applies.
 * A provider that cannot parse one exits, and a service manager then restarts it in a loop. `fabric service install`
 * reads this table before it replaces a running service, so a new saved file belongs here.
 */
export const savedState = {
  enrollment: { file: "membership.json", parse: membershipWire.enrollment },
  authority: { file: "authority.json", parse: membershipWire.authority },
  localScopes: { file: "local-scopes.json", parse: membershipWire.localScopes },
  update: { file: "update.json", parse: (bytes: Uint8Array) => {
    const state = parseProviderUpdateState(bytes);
    if (!state.ok) throw new Error(`Invalid provider update state at ${state.error.path}. ${state.error.message}`);
    return state.value;
  } },
} as const;

/** The first saved file in `home` that this build cannot read, with the reason. Reads only, and creates nothing. */
export async function unreadableSavedState(home: string): Promise<string | undefined> {
  for (const { file, parse } of Object.values(savedState)) {
    const path = join(home, file);
    try { parse(await privateRead(path)); }
    catch (error) {
      if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") continue;
      return `${path}: ${errorMessage(error)}`;
    }
  }
  return undefined;
}
