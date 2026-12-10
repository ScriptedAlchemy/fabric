// Build the fabric-span guest agent for linux/arm64 guests and record its digest.
//   node scripts/build-span.mjs [dist directory]
// The binary lands in DIST/span/linux-arm64/fabric-span and DIST/span/manifest.json records its SHA-256
// and the Go version. The build is static, has no VCS stamp, build ID or symbol table, and trims paths,
// so one Go version builds the same bytes on any host.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = resolve(process.argv[2] ?? process.env.UNKERNEL_BUILD_DIR ?? join(root, "dist"));
const out = join(dist, "span/linux-arm64");
const file = join(out, "fabric-span");
const go = process.env.GO ?? "go";
const env = { ...process.env, CGO_ENABLED: "0", GOOS: "linux", GOARCH: "arm64", GOFLAGS: "", GOTOOLCHAIN: "local" };

mkdirSync(out, { recursive: true });
execFileSync(go, ["build", "-trimpath", "-buildvcs=false", "-ldflags=-s -w -buildid=", "-o", file, "."],
  { cwd: join(root, "native/span"), env, stdio: "inherit" });
const version = execFileSync(go, ["env", "GOVERSION"], { env, encoding: "utf8" }).trim();
const sha256 = createHash("sha256").update(readFileSync(file)).digest("hex");
writeFileSync(join(dist, "span/manifest.json"), JSON.stringify({ "linux-arm64": { "fabric-span": { file: "linux-arm64/fabric-span", sha256, go: version } } }, null, 2) + "\n");
console.log(`span/linux-arm64/fabric-span ${sha256} ${version}`);
