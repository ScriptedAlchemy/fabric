import { writeSync } from "node:fs";
import { parseArgs } from "node:util";
import { createFabric } from "./sdk.ts";
import { selectTask } from "./remote-task.ts";
import type { RemoteTask } from "./remote-task.ts";
import { writeOutput } from "./output.ts";
import { UsageError, recordDescriptor, reportDescriptor } from "./usage.ts";
import { encodeJobRecord } from "./job-record.ts";
import type { JobRecord } from "./job-record.ts";

export function describeTask({ name, providerName, task }: RemoteTask) {
  const summary = [task.execution ?? "guest", ...task.requires ?? [], task.cpus && `${task.cpus} ${task.cpus === 1 ? "CPU" : "CPUs"}`,
    task.memoryMiB && `${task.memoryMiB} MiB`, task.image, task.files && "needs --project DIR (read-write)",
    task.execution === "workspace" && "needs --workspace NAME"].filter(Boolean).join(" · ");
  const inputs = task.inputs && Object.entries(task.inputs).map(([key, type]) => `--${key} <${type}>`).join(" ");
  const grant = task.files ? " --project DIR" : task.execution === "workspace" ? " --workspace NAME" : "";
  const usage = inputs && `fabric call ${name}${grant} -- ${inputs}`;
  return [`${name} from ${providerName} · ${summary}`, task.description, usage].filter(Boolean).join("\n  ");
}

export function parseTaskPin(pin: string | undefined) {
  const parts = pin?.split("@") ?? [];
  const [publisher, artifactManifest] = parts;
  if (parts.length !== 2 || !publisher || !artifactManifest) throw new UsageError("Supply a trusted --pin PUBLISHER@DIGEST or set FABRIC_PIN.");
  return { publisher, artifactManifest };
}

export async function remoteTasks(command: "call" | "tasks", args: string[], signal: AbortSignal) {
  const at = args.indexOf("--");
  const { values, positionals } = parseArgs({ args: at < 0 ? args : args.slice(0, at), allowPositionals: true,
    options: { "report-fd": { type: "string" }, "record-fd": { type: "string" }, pin: { type: "string" }, from: { type: "string" }, json: { type: "boolean" }, "dry-run": { type: "boolean" },
      project: { type: "string" }, workspace: { type: "string" } } });
  const [name] = positionals;
  if (command === "tasks" && (positionals.length || at >= 0 || values["dry-run"] || values.project !== undefined || values.workspace !== undefined)) {
    throw new UsageError("Use fabric tasks [--pin PIN] [--from NAME] [--json].");
  }
  if (command === "call" && (!name || positionals.length !== 1 || (values.json && !values["dry-run"]))) {
    throw new UsageError("Use fabric call TASK [--dry-run [--json]] [-- ARGS...].");
  }
  const pin = parseTaskPin(values.pin ?? process.env.FABRIC_PIN);
  const report = reportDescriptor(values["report-fd"]);
  const records = recordDescriptor(values["record-fd"], report);
  const options = { signal, ...(values.from !== undefined && { from: values.from }) };
  await using fabric = createFabric({ releases: { pins: [pin] } });
  if (command === "tasks" || values["dry-run"]) {
    const tasks = await fabric.tasks(options);
    if (name) {
      const selected = selectTask(tasks, name);
      console.log(values.json ? JSON.stringify(selected) : describeTask(selected) + "\nMetadata only. No task code loaded.");
    } else {
      console.log(values.json ? JSON.stringify(tasks) : tasks.map(describeTask).join("\n") || "No approved tasks advertised.");
    }
    return 0;
  }
  const result = await fabric.call(name!, at < 0 ? [] : args.slice(at + 1), {
    ...options, ...(values.project !== undefined && { project: values.project }),
    ...(values.workspace !== undefined && { workspace: values.workspace }),
    onReport: chunk => { writeSync(report ?? 2, chunk); },
    ...(records !== undefined && { onRecord: (record: JobRecord) => { writeSync(records, encodeJobRecord(record)); } }),
    onStdout: chunk => writeOutput(process.stdout, chunk, signal), onStderr: chunk => writeOutput(process.stderr, chunk, signal),
  });
  return result.exitCode ?? 1;
}
