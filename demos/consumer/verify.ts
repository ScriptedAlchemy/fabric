export const task = {
  name: "repo.verify",
  description: "Check an artifact against its expected SHA-256",
  inputs: { artifact: "string", digest: "string" },
  files: "project",
  requires: ["wasm"],
  cpus: 1,
  memoryMiB: 256,
};

export function run({ artifact, digest }: { artifact: string; digest: string }) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Expected a lowercase SHA-256.");
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(artifact)) throw new Error("Give one file name.");
  return ["sh", "-ec", 'printf "%s  %s\\n" "$1" "$2" | sha256sum -c -', "verify", digest, artifact];
}
