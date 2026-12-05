import type { NegotiationResult } from "./types.ts";

export function negotiateContract(ours: readonly number[], theirs: readonly number[]): NegotiationResult {
  const ourVersions = [...ours];
  const theirVersions = [...theirs];
  const ourSet = new Set(ourVersions);
  const common = theirVersions.filter((version) => ourSet.has(version));
  if (common.length > 0) return { ok: true, version: Math.max(...common) };

  const ourMaximum = ourVersions.length === 0 ? undefined : Math.max(...ourVersions);
  const theirMaximum = theirVersions.length === 0 ? undefined : Math.max(...theirVersions);
  const older = ourMaximum === undefined || theirMaximum === undefined || ourMaximum === theirMaximum
    ? "unknown"
    : ourMaximum < theirMaximum
      ? "ours"
      : "theirs";
  return {
    ok: false,
    error: { kind: "incompatible-contract", older, ours: ourVersions, theirs: theirVersions },
  };
}
