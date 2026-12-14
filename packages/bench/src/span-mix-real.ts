import { hash } from "./derive.ts";

export const realJobs = [
  { id: "pigz", represents: "Six-thread pigz compression of the Linux source archive", cpus: 6, memoryMiB: 512 },
  { id: "project-build", represents: "Fabric's full npm run build from its pinned checkout", cpus: 8, memoryMiB: 4096 },
  { id: "browser", represents: "Chromium PDF rendering of 23 Fabric documents four times", cpus: 2, memoryMiB: 1536 },
  { id: "install", represents: "Offline npm ci of the pinned Fabric checkout", cpus: 2, memoryMiB: 1024 },
  { id: "project-test", represents: "42 offline Fabric Node test files with 268 tests", cpus: 5, memoryMiB: 3072 },
  { id: "c-build", represents: "Compile and link zstd 1.5.7 and run the resulting compressor", cpus: 8, memoryMiB: 2048 },
  { id: "gzip", represents: "Single-thread gzip compression of the Linux source archive", cpus: 1, memoryMiB: 512 },
  { id: "probe", represents: "At least 200 monotonic wake deadlines at 50 ms intervals", cpus: 1, memoryMiB: 256 },
] as const;

export const realProbeSamples = 200;
const sourceHash = "13204dafdd4631d707c91818842da5e1b515047bdd1a2a4147d0e7cee03d73e9";
const browserProof = Array.from({ length: 4 }, (_, copy) =>
  Array.from({ length: 23 }, (_, i) => `${copy} span-document-${String(i).padStart(2, "0")}\n`).join("")).join("");

export const realExpected = new Map([
  ["browser/proof", hash(browserProof)],
  ["install/proof", "368a4c00b2a7d06678132f356110cf21b31753dde0f31805bcae8a8a8e3e7f69"],
  ["project-build/proof", hash("node filesystem machine run sharedMemory\nweb filesystem machine\ncli commands and contract status 7\n")],
  ["project-test/proof", "b7d8f6f1e22acd5b737a41eb2c118b53e36a9439f501c9bcb0d81826524367df"],
  ["c-build/linux.tar.zst", sourceHash],
  ["gzip/linux.tar.gz", sourceHash],
  ["pigz/linux-1.tar.gz", sourceHash],
  ["pigz/linux-2.tar.gz", sourceHash],
  ["pigz/linux-3.tar.gz", sourceHash],
]);

export const realDecoders = new Map([
  ["c-build/linux.tar.zst", "zstd"],
  ["gzip/linux.tar.gz", "gzip"],
  ["pigz/linux-1.tar.gz", "gzip"],
  ["pigz/linux-2.tar.gz", "gzip"],
  ["pigz/linux-3.tar.gz", "gzip"],
] as const);

const project = `mkdir "$scratch/project"
tar -xf /opt/span/project.tar -C "$scratch/project"
cd "$scratch/project"`;

const dependencies = `${project}
tar -xf /opt/span/dependencies.tar`;

export const stageBuildKernel = `mkdir -p build
cp /opt/span/kernel/*.wasm build/`;

const archive = "/opt/span/linux-6.12.120.tar";

function privateTemp(prefix: string) {
  return `base=/tmp
if [ -d "/span-local" ]; then base=/span-local; fi
TMPDIR=$(mktemp -d "$base/${prefix}.XXXXXXXX")
export TMPDIR
trap 'rm -rf -- "$TMPDIR"' EXIT`;
}

export const realScripts: Record<typeof realJobs[number]["id"], { setup?: string; body: string }> = {
  browser: { body: `${privateTemp("chromium")}
node /opt/span/browser.mjs "$scratch" > "$out/proof"` },
  install: { setup: project, body: `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --offline --cache /opt/span/npm-cache --logs-max=0 --no-audit --no-fund
node /opt/span/check.mjs install > "$out/proof"` },
  "project-build": { setup: `${dependencies}
${stageBuildKernel}`, body: `export PATH=/usr/local/go/bin:$PATH GOTOOLCHAIN=local
npm run build
node /opt/span/check.mjs build > "$out/proof"` },
  "project-test": { setup: dependencies, body: `${privateTemp("tests")}
node --test --test-reporter=tap $(cat /opt/span/test-files.txt) > "$scratch/tests.tap" || {
  cat "$scratch/tests.tap" >&2
  exit 1
}
node /opt/span/check.mjs tests "$scratch/tests.tap" > "$out/proof"` },
  "c-build": { setup: `mkdir "$scratch/project"
tar -xf /opt/span/zstd.tar.gz -C "$scratch/project" --strip-components=1
cd "$scratch/project"`, body: `make -j8 zstd
./programs/zstd -q -c ${archive} > "$out/linux.tar.zst"` },
  gzip: { body: `gzip -n -c ${archive} > "$out/linux.tar.gz"` },
  pigz: { body: `for index in 1 2 3; do
  pigz -n -p 6 -c ${archive} > "$out/linux-$index.tar.gz"
done` },
  // The benchmark installs the same static helper in both tiers.
  probe: { body: "" },
};
