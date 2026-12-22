import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Refuse a runner image whose baked guest images are not the ones the locked unkernel package asks for.
//   node unkernel-cache.mjs PACKAGE_LOCK CACHE
const [lock, cache] = process.argv.slice(2);
const { version } = JSON.parse(readFileSync(lock, "utf8")).packages["node_modules/unkernel"];
const baked = readdirSync(cache);
if (baked.length !== 1 || baked[0] !== `v${version}`) {
  throw new Error(`The runner image bakes the guest images of unkernel ${baked.join(", ")}, but package-lock.json locks v${version}. Update UNKERNEL_VERSION and both digests in scripts/fleet-ci/Dockerfile.`);
}
const directory = join(cache, baked[0]);
const { distros } = JSON.parse(readFileSync(join(directory, "distros.json"), "utf8"));
const { file, size, sha256 } = distros.find(({ name }) => name === "alpine");
const bytes = readFileSync(join(directory, file));
if (bytes.length !== size || createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Error(`${file} does not match distros.json.`);
