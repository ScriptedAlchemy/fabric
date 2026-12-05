import { arrayAt, child, fail, numberAt, ok, snapshotInput } from "./validation.ts";
import type { NegotiationResult, ParseResult } from "./types.ts";

function versionsAt(value: unknown, side: "ours" | "theirs"): ParseResult<readonly number[]> {
  const path = `$.${side}`;
  const snapshot = snapshotInput(value);
  if (!snapshot.ok) {
    return { ok: false, error: { ...snapshot.error, path: path + snapshot.error.path.slice(1) } };
  }
  const array = arrayAt(snapshot.value, path);
  if (!array.ok) return array;
  if (array.value.length > 64) return fail(path, "invalid-value", "At most 64 contract versions are allowed.");
  const versions: number[] = [];
  const seen = new Set<number>();
  for (let index = 0; index < array.value.length; index++) {
    const itemPath = child(path, index);
    const version = numberAt(array.value[index], itemPath, { integer: true, minimum: 1 });
    if (!version.ok) return version;
    if (seen.has(version.value)) return fail(itemPath, "invalid-value", "Contract versions must be unique.");
    seen.add(version.value);
    versions.push(version.value);
  }
  return ok(versions);
}

function maximum(versions: readonly number[]): number | undefined {
  let result: number | undefined;
  for (const version of versions) {
    if (result === undefined || version > result) result = version;
  }
  return result;
}

export function negotiateContract(ours: readonly number[], theirs: readonly number[]): NegotiationResult {
  const ourVersions = versionsAt(ours, "ours");
  if (!ourVersions.ok) return ourVersions;
  const theirVersions = versionsAt(theirs, "theirs");
  if (!theirVersions.ok) return theirVersions;

  const ourSet = new Set(ourVersions.value);
  let common: number | undefined;
  for (const version of theirVersions.value) {
    if (ourSet.has(version) && (common === undefined || version > common)) common = version;
  }
  if (common !== undefined) return { ok: true, version: common };

  const ourMaximum = maximum(ourVersions.value);
  const theirMaximum = maximum(theirVersions.value);
  const older = ourMaximum === undefined || theirMaximum === undefined || ourMaximum === theirMaximum
    ? "unknown"
    : ourMaximum < theirMaximum
      ? "ours"
      : "theirs";
  return {
    ok: false,
    error: { kind: "incompatible-contract", older, ours: ourVersions.value, theirs: theirVersions.value },
  };
}
