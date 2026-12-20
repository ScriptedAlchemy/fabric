import { execFileSync } from "node:child_process";

export const knownLabels = {
  portable: "fabric-linux",
  arm: "fabric-linux-arm64",
  x64: "fabric-linux-x64",
  fleet: "fabric-fleet",
};

export function readyLabels(runners) {
  return Object.values(knownLabels).filter(label => runners.some(runner =>
    runner.status === "online" && runner.busy === false && runner.labels.some(item => item.name === label)));
}

if (import.meta.main) {
  const repository = process.argv[2];
  if (!repository) throw new Error("Pass the repository as OWNER/REPO");
  const actions = "repos/" + repository + "/actions";
  const gh = (...args) => execFileSync("gh", args, { encoding: "utf8", timeout: 20_000 });
  const pages = gh("api", "--paginate", actions + "/runners?per_page=100", "--jq", ".runners|@json");
  const runners = pages.trim().split("\n").flatMap(page => JSON.parse(page));
  const value = JSON.stringify({ at: Date.now(), labels: readyLabels(runners) });
  gh("variable", "set", "FABRIC_IDLE_RUNNERS", "--env", "fabric-ci-routing", "--repo", repository, "--body", value);
}
