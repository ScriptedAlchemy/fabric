import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../native/bazel", import.meta.url));
const out = join(process.argv[2], "bazel");
mkdirSync(out, { recursive: true });
const manifest = {};
for (const GOOS of ["darwin", "linux"]) {
  for (const GOARCH of ["arm64", "amd64"]) {
    const key = GOOS + "-" + (GOARCH === "amd64" ? "x64" : GOARCH);
    const file = join(out, key);
    execFileSync(process.env.GO ?? "go", ["build", "-mod=readonly", "-buildvcs=false", "-trimpath",
      "-ldflags=-s -w", "-o", file, "."], {
      cwd, stdio: "inherit", env: { ...process.env, CGO_ENABLED: "0", GOOS, GOARCH, GOFLAGS: "", GOWORK: "off" },
    });
    manifest[key] = createHash("sha256").update(readFileSync(file)).digest("hex");
  }
}
writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest) + "\n");
