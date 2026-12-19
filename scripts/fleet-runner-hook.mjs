// The fleet runner runs this before every job, through ACTIONS_RUNNER_HOOK_JOB_STARTED.
import { readFileSync } from "node:fs";

export function fleetJobRefusal(env, event) {
  const repository = env.GITHUB_REPOSITORY;
  if (!repository || !env.GITHUB_WORKFLOW_REF?.startsWith(`${repository}/.github/workflows/unkernel.yml@`)) {
    return `workflow ${env.GITHUB_WORKFLOW_REF ?? "unknown"} is not this repository's unkernel.yml`;
  }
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

if (import.meta.main) {
  let event;
  try {
    event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  } catch (error) {
    console.error(`fleet runner: cannot read the event payload: ${error.message}`);
    process.exit(1);
  }
  const refusal = fleetJobRefusal(process.env, event);
  if (refusal) {
    console.error(`fleet runner: refused: ${refusal}`);
    process.exit(1);
  }
}
