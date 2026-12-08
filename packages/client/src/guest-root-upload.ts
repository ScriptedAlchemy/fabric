import type { Readable } from "node:stream";
import { guestRootHeader, parseJobOutcomeJson } from "@fabric/contract";
import type { GuestRoot, JobId } from "@fabric/contract";
import { membershipBodyLimit } from "@fabric/contract/membership";
import type { ProviderAddress } from "@fabric/contract/membership";
import { pinnedRequest, readMembershipBody } from "@fabric/contract/membership-tls";

export async function stageGuestRoot(target: ProviderAddress, grant: string, id: JobId, root: GuestRoot,
  archive: () => Readable, signal: AbortSignal) {
  let sending = false;
  const response = await pinnedRequest(target, `/v1/guest-roots/${target.id}/${id}`, { signal, method: "PUT",
    headers: { authorization: `Bearer ${grant}`, expect: "100-continue", "content-type": "application/octet-stream",
      "content-length": root.archiveBytes, [guestRootHeader]: JSON.stringify(root) },
    body: () => { sending = true; return archive(); },
  });
  try {
    if (response.statusCode === 204) {
      const header = response.headers["server-timing"];
      const timing = typeof header === "string" ? /^root-transfer;dur=(\d+), root-build;dur=(\d+)$/.exec(header) : null;
      return { status: "ready" as const, ...(sending && timing ? { transferMs: Number(timing[1]), buildMs: Number(timing[2]) } : {}) };
    }
    const body = await readMembershipBody(response, membershipBodyLimit);
    const parsed = parseJobOutcomeJson(new TextDecoder("utf-8", { fatal: true }).decode(body));
    const reason = parsed.ok && parsed.value.status === "refused" && parsed.value.reason.kind === "no-fit"
      ? parsed.value.reason.providers.map(provider => provider.why).join("; ") : `Root upload returned HTTP ${response.statusCode}`;
    return { status: !sending && response.statusCode === 429 ? "busy" as const : "failed" as const, reason };
  } finally {
    response.destroy();
  }
}
