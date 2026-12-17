import { workerData } from "node:worker_threads";
import { field, isRecord } from "@fabric/contract/wire";
import { parseApplicationHostDescription, parseApplicationHostResponse } from "@fabric/contract/application";
import type { ApplicationHost } from "./types.ts";
import { parsed } from "./transport.ts";
import { serveWorkerApplicationHost } from "./worker.ts";

function isHost(value: unknown): value is ApplicationHost {
  const description = parseApplicationHostDescription({ id: field(value, "id"), kind: field(value, "kind"), resources: field(value, "resources") });
  const stream = field(value, "stream");
  return description.ok && (stream === undefined || typeof stream === "function") &&
    ["create", "inspect", "invoke", "retain", "release", "close", "dispose"].every(name => typeof field(value, name) === "function");
}

const response = parsed(parseApplicationHostResponse({ schema: 1, id: "bootstrap", ok: true, result: workerData }));
if (!response.ok || !isRecord(response.result)) throw new TypeError("Invalid worker application bootstrap");
const configuration = response.result;
const module = field(configuration, "module");
const data = field(configuration, "data");
const maxBytes = field(configuration, "maxMessageBytes");
const maxPending = field(configuration, "maxPending");
if (typeof module !== "string" || new URL(module).protocol !== "file:" ||
    typeof maxBytes !== "number" || typeof maxPending !== "number") throw new TypeError("Invalid worker application bootstrap fields");
const loaded: unknown = await import(module);
const createHost = field(loaded, "createHost");
if (typeof createHost !== "function") throw new TypeError("Worker bootstrap module must export createHost(data)");
const host: unknown = await Reflect.apply(createHost, loaded, [data]);
if (!isHost(host)) throw new TypeError("Worker bootstrap createHost() did not return an application host");
serveWorkerApplicationHost(host, { maxMessageBytes: maxBytes, maxPending });
