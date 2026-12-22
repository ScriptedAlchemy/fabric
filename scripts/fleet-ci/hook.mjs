import { readFileSync } from "node:fs";

function fleetJobRefusal(env, event, policy) {
  const repository = env.GITHUB_REPOSITORY;
  const mac = policy === "fabric-mac" || policy === "fabric-mac-main";
  if (policy !== "fabric" && !mac) {
    const ref = env.GITHUB_REF;
    const workflow = env.GITHUB_WORKFLOW_REF;
    if (env.GITHUB_EVENT_NAME !== "workflow_dispatch" || !repository || event?.repository?.full_name !== repository ||
        !ref?.startsWith("refs/heads/") || !workflow?.startsWith(`${repository}/.github/workflows/`) ||
        !workflow.endsWith(`@${ref}`) || !env.GITHUB_JOB || policy !== `${workflow}#${env.GITHUB_JOB}`) {
      return "this listener accepts only its approved manual workflow, branch and job";
    }
    return;
  }
  const workflows = ["unkernel.yml", "disk-handoff.yml"];
  if (!repository || !workflows.some(file => env.GITHUB_WORKFLOW_REF?.startsWith(`${repository}/.github/workflows/${file}@`))) {
    return `workflow ${env.GITHUB_WORKFLOW_REF ?? "unknown"} is not this repository's ${workflows.join(" or ")}`;
  }
  // Branches from before route moved to the live Span still send it here.
  if (mac && !["route", "mac-helper"].includes(env.GITHUB_JOB)) {
    return "the Mac runner accepts only the route and mac-helper jobs";
  }
  if (policy === "fabric-mac" && env.GITHUB_EVENT_NAME !== "pull_request") return "this Mac accepts only pull requests";
  switch (env.GITHUB_EVENT_NAME) {
    case "push":
    case "workflow_dispatch":
      return env.GITHUB_REF === "refs/heads/main" ? undefined : `${env.GITHUB_EVENT_NAME} runs reach the fleet only on main`;
    case "pull_request": {
      const head = event?.pull_request?.head?.repo?.full_name;
      return head === repository ? undefined : `pull requests from ${head ?? "an unknown repository"} never reach the fleet`;
    }
    default:
      return `${env.GITHUB_EVENT_NAME ?? "unknown"} events never reach the fleet`;
  }
}

let event, policy;
try {
  policy = readFileSync(process.argv[2], "utf8").trim();
  event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
} catch (error) {
  console.error(`fleet runner: cannot read the runner policy or event payload: ${error.message}`);
  process.exit(1);
}
const refusal = fleetJobRefusal(process.env, event, policy);
if (refusal) {
  console.error(`fleet runner: refused: ${refusal}`);
  process.exit(1);
}
