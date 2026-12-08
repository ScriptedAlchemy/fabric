import { parseJobEventJson, parseJobOutcomeJson, readLines } from "@fabric/contract";
import type { GuestJob, JobEvent, JobId, JobOutcome, MountGrant } from "@fabric/contract";
import type { ProviderAddress } from "@fabric/contract/membership";
import { membershipBodyLimit } from "@fabric/contract/membership";
import { pinnedRequest, readMembershipBody } from "@fabric/contract/membership-tls";
import type { IncomingMessage } from "node:http";

async function* bytes(response: IncomingMessage) {
  for await (const chunk of response) {
    if (!Buffer.isBuffer(chunk)) throw new TypeError("Expected binary HTTP data");
    yield chunk;
  }
}

export async function runEnrolledGuest(target: ProviderAddress, grant: string, job: GuestJob,
  signal: AbortSignal, onEvent: (event: JobEvent) => void,
  { id, grants }: { readonly id: JobId; readonly grants: readonly MountGrant[] }): Promise<JobOutcome> {
  const provider = target.id;
  let accepted = false;
  let response;
  try {
    response = await pinnedRequest(target, `/v1/guest-jobs/${provider}/${id}`, { method: "POST", signal, idleMs: 45_000,
      headers: { authorization: `Bearer ${grant}`, "content-type": "application/json",
        ...(grants.length ? { "x-fabric-mount-grants": JSON.stringify(grants) } : {}) },
      body: JSON.stringify(job) });
    if (response.statusCode !== 200) {
      const body = await readMembershipBody(response, membershipBodyLimit);
      const parsed = parseJobOutcomeJson(new TextDecoder("utf-8", { fatal: true }).decode(body));
      if (parsed.ok && parsed.value.status === "refused") return parsed.value;
      throw new Error(`Unexpected HTTP ${response.statusCode} from the provider`);
    }
    if (response.headers["content-type"] !== "application/x-ndjson") throw new Error("Expected a guest job stream");
    for await (const line of readLines(bytes(response))) {
      if (!line) continue;
      const event = parseJobEventJson(line);
      if (event.ok) {
        if (event.value.type === "accepted") {
          if (accepted || event.value.job !== id || event.value.provider !== provider) throw new Error("Invalid guest job acceptance");
          accepted = true;
        } else if (!accepted) throw new Error("Provider sent an event before acceptance");
        onEvent(event.value);
        continue;
      }
      const parsed = parseJobOutcomeJson(line);
      if (!parsed.ok || !accepted) throw new Error("Invalid guest job outcome");
      const outcome = parsed.value;
      if (outcome.status === "lost" && outcome.provider === provider) return outcome;
      if ((outcome.status !== "done" && outcome.status !== "killed") || outcome.receipt.job !== id ||
          outcome.receipt.kind !== "guest" || outcome.receipt.provider.id !== provider ||
          ((job.root || job.backend === "native-vm") && outcome.receipt.backend.kind !== "native-vm") ||
          (job.backend === "wasm" && outcome.receipt.backend.kind !== "wasm") ||
          outcome.receipt.root?.sha256 !== job.root?.sha256) throw new Error("Guest receipt does not match the submission");
      return outcome;
    }
    throw new Error("Provider closed the stream without a result");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { status: accepted ? "lost" : "unknown", provider, reason };
  } finally {
    response?.destroy();
  }
}
