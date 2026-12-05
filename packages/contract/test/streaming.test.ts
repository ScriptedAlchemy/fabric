import assert from "node:assert/strict";
import test from "node:test";
import {
  parseJobId,
  parseJobOutcome,
  parseProviderId,
  readLines,
} from "../src/index.ts";
import type {
  CapabilityResponse,
  JobEvent,
  JobOutcome,
  ParseResult,
  ProviderId,
} from "../src/index.ts";
import { doneOutcome, jobId, providerId } from "./fixtures.ts";

function parsed<T>(result: ParseResult<T>): T {
  assert.equal(result.ok, true, result.ok ? undefined : result.error.message);
  return result.value;
}

function response(frames: readonly (JobEvent | JobOutcome)[], broken = false): CapabilityResponse {
  const text = frames.map((frame) => `${JSON.stringify(frame)}\n`).join("");
  const bytes = new TextEncoder().encode(text);
  const body = (async function* () {
    for (let offset = 0; offset < bytes.length; offset += 5) yield bytes.slice(offset, offset + 5);
    if (broken) throw new Error("Provider disconnected.");
  })();
  return {
    status: 200,
    headers: { "content-type": "application/x-ndjson" },
    body,
    lines: () => readLines(body),
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

async function client(stream: CapabilityResponse): Promise<JobOutcome> {
  let acceptedProvider: ProviderId | undefined;
  try {
    for await (const line of stream.lines()) {
      const frame: unknown = JSON.parse(line);
      if (typeof frame !== "object" || frame === null) continue;
      if (Reflect.get(frame, "status") === "done") return parsed(parseJobOutcome(frame));
      if (Reflect.get(frame, "type") === "accepted") {
        acceptedProvider = parsed(parseProviderId(Reflect.get(frame, "provider")));
      }
    }
  } catch {
    return returnLostIfDisconnected();
  }
  return returnLostIfDisconnected();

  function returnLostIfDisconnected(): JobOutcome {
    return acceptedProvider === undefined
      ? { status: "unknown", reason: "The provider disconnected before accepting the job." }
      : { status: "lost", provider: acceptedProvider, reason: "The provider disconnected after accepting the job." };
  }
}

const accepted: JobEvent = {
  type: "accepted",
  job: parsed(parseJobId(jobId)),
  provider: parsed(parseProviderId(providerId)),
};
const done = parsed(parseJobOutcome(doneOutcome));

test("an in-process provider and client distinguish done, lost, and unknown", async () => {
  assert.equal((await client(response([accepted, done]))).status, "done");

  const lost = await client(response([accepted], true));
  assert.equal(lost.status, "lost");
  if (lost.status === "lost") assert.equal(lost.provider, accepted.provider);

  const unknown = await client(response([], true));
  assert.equal(unknown.status, "unknown");
  if (unknown.status === "unknown") assert.equal(unknown.provider, undefined);
});

test("readLines joins UTF-8 chunks, handles CRLF, and emits a final unterminated line", async () => {
  const bytes = new TextEncoder().encode("first\r\nπ\nlast");
  async function* chunks() {
    yield bytes.slice(0, 8);
    yield bytes.slice(8, 9);
    yield bytes.slice(9);
  }
  const lines: string[] = [];
  for await (const line of readLines(chunks())) lines.push(line);
  assert.deepEqual(lines, ["first", "π", "last"]);
});
