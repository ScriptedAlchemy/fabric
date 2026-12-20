import { basename, dirname } from "node:path";
import { parseArgs } from "node:util";
import { parseDocument } from "yaml";
import { field, isRecord } from "@fabric/contract/wire";
import { projectFile } from "./project-profile.ts";
import { UsageError } from "./usage.ts";

const guestMinutes = 59;
const idleMinutes = 15;
const startupAndTeardownMinutes = 9;
const jobMinutes = guestMinutes - idleMinutes - startupAndTeardownMinutes;

function workflowJobs(source: string) {
  const document = parseDocument(source, { prettyErrors: false, logLevel: "silent" });
  if (document.errors.length || document.warnings.length) throw new UsageError("Invalid or unsupported workflow YAML.");
  let workflow: unknown;
  try { workflow = document.toJS({ maxAliasCount: 0 }); }
  catch { throw new UsageError("Use a workflow without YAML aliases for this check."); }
  if (!isRecord(workflow) || !isRecord(workflow.jobs) || !Object.keys(workflow.jobs).length) {
    throw new UsageError("Expected a workflow with a jobs mapping.");
  }
  return Object.entries(workflow.jobs).map(([id, job]) => {
    if (!/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(id) || !isRecord(job)) throw new UsageError("Invalid workflow job.");
    const problems = new Set<string>();
    const uploads = new Set<string>();
    const downloads = new Set<string>();
    const timeout = job["timeout-minutes"] ?? 360;
    if (!Number.isSafeInteger(timeout) || typeof timeout !== "number" || timeout < 1 || timeout > jobMinutes) {
      const duration = typeof timeout === "number" ? `${timeout} min` : "dynamic";
      problems.add(`timeout ${duration}. Set a limit of 1 to ${jobMinutes} min (${guestMinutes} min guest including up to ${idleMinutes} min idle)`);
    }
    if (job.container || job.services) problems.add("job containers and services require Docker");
    const permissions = job.permissions ?? workflow.permissions;
    if (permissions === "write-all" || (isRecord(permissions) && Object.values(permissions).includes("write"))) {
      problems.add("review write permissions, including OIDC, before moving to a read-only runner");
    }
    if (!Array.isArray(job.steps) || !job.steps.length) problems.add("no inline steps to check");
    else for (const step of job.steps) {
      if (!isRecord(step) || !(typeof step.run === "string" || typeof step.uses === "string")) {
        throw new UsageError(`Invalid step in job ${id}.`);
      }
      const action = typeof step.uses === "string" ? step.uses.split("@")[0]!.toLowerCase() : "";
      if (action.startsWith("docker://")) problems.add("Docker actions require a daemon");
      if (action === "tailscale/github-action" || field(step.with, "tailscale-client-id")) {
        problems.add("check Tailscale enrollment. Keep jobs that require hosted OIDC on GitHub-hosted runners");
      }
      const name = field(step.with, "name");
      if (action === "actions/upload-artifact") uploads.add(typeof name === "string" ? name : "artifact");
      if (action === "actions/download-artifact") downloads.add(typeof name === "string" ? name : "*");
    }
    return { id, problems, uploads, downloads };
  });
}

function checkArtifactHandoffs(jobs: ReturnType<typeof workflowJobs>) {
  for (const producer of jobs) for (const name of producer.uploads) {
    for (const consumer of jobs) {
      if (consumer === producer || !(consumer.downloads.has(name) || consumer.downloads.has("*"))) continue;
      const label = /^[\w.-]+$/.test(name) ? name : "(dynamic name)";
      const issue = `artifact ${label} from ${producer.id} to ${consumer.id} may cross architectures. Pin both jobs if it contains native code`;
      producer.problems.add(issue);
      consumer.problems.add(issue);
    }
  }
}

export async function ciCommand(args: string[]) {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: { job: { type: "string" } } });
  const [action, path = ".github/workflows/ci.yml"] = positionals;
  if (action !== "doctor" || positionals.length > 2) throw new UsageError("Use fabric ci doctor [WORKFLOW] [--job ID].");
  const source = await projectFile(dirname(path), basename(path));
  if (source === undefined) throw new UsageError(`No workflow at ${path}.`);
  const jobs = workflowJobs(source);
  checkArtifactHandoffs(jobs);
  const selected = jobs.filter(job => values.job === undefined || job.id === values.job);
  if (!selected.length) throw new UsageError(`Unknown job. Choose from ${jobs.map(job => job.id).join(", ")}.`);
  console.log("fabric-linux · static review for x64 or ARM64 · 4 vCPUs · 8 GiB");
  for (const job of selected) {
    console.log(job.id, job.problems.size ? "· review" : "· no known blockers");
    for (const issue of job.problems) console.log("  -", issue);
  }
  return selected.some(job => job.problems.size) ? 1 : 0;
}
