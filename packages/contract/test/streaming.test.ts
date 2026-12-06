import assert from "node:assert/strict";
import test from "node:test";
import {
  parseJobEventJson,
  parseJobId,
  parseJobOutcome,
  parseJobOutcomeJson,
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
import { decodeJsonText } from "../src/validation.ts";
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
    json: async () => {
      const decoded = decodeJsonText(text);
      if (!decoded.ok) throw new Error(decoded.error.message);
      return decoded.value;
    },
  };
}

async function client(stream: CapabilityResponse): Promise<JobOutcome> {
  let acceptedProvider: ProviderId | undefined;
  try {
    for await (const line of stream.lines()) {
      const event = parseJobEventJson(line);
      if (event.ok) {
        const frame = event.value;
        if (frame.type === "accepted") {
          if (frame.job !== accepted.job || frame.provider !== accepted.provider) {
            throw new Error("Acceptance names a different job or provider.");
          }
          acceptedProvider = frame.provider;
        }
        continue;
      }
      const outcome = parseJobOutcomeJson(line);
      if (outcome.ok && outcome.value.status === "done") return outcome.value;
      throw new Error("Malformed or unexpected response frame.");
    }
  } catch (error) {
    if (!(error instanceof Error) || !/disconnect/i.test(error.message)) {
      return { status: "unknown", reason: `Protocol error: ${String(error)}` };
    }
  }
  return returnLostIfDisconnected();

  function returnLostIfDisconnected(): JobOutcome {
    return acceptedProvider === undefined
      ? { status: "unknown", reason: "The provider disconnected before accepting the job." }
      : { status: "lost", provider: acceptedProvider, reason: "The provider disconnected after accepting the job." };
  }
}

const accepted: Extract<JobEvent, { type: "accepted" }> = {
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

test("a malformed or mismatched acceptance is a protocol error, not a confirmed loss", async () => {
  const body = (async function* () {
    yield new TextEncoder().encode(`${JSON.stringify({ type: "accepted", provider: providerId })}\n`);
  })();
  const malformed = { ...response([]), body, lines: () => readLines(body) };
  const malformedResult = await client(malformed);
  assert.equal(malformedResult.status, "unknown");
  assert.match(malformedResult.reason, /protocol error/i);

  const mismatch = await client(response([{ ...accepted, job: parsed(parseJobId("job-other")) }], true));
  assert.equal(mismatch.status, "unknown");
  assert.match(mismatch.reason, /protocol error/i);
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
