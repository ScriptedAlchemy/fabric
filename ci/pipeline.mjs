// Fabric's CI, as data. Each job runs its commands in order in a fresh native guest with a private copy of the commit.
const image = "fabric-ci:ondemand-amd64-3ab3b89401a6";
const guest = { image, platform: "linux/amd64", cpus: 4, memoryMiB: 8192, timeout: "35m" };
const install = ["npm", "ci", "--no-audit", "--no-fund"];

export const jobs = {
  checks: { ...guest, commands: [install, ["npm", "run", "typecheck"], ["npm", "test"]] },
  go: { ...guest, commands: [
    ["go", "-C", "native/vz/network", "test", "-race", "./..."],
    ["go", "-C", "scripts/fleet-ci/coordinator", "test", "-mod=readonly", "-race", "./..."],
    ["go", "-C", "native/span", "test", "-race", "./..."],
    ["go", "-C", "native/bazel", "test", "-race", "./..."],
  ] },
};
