// Adopts one release into a cache in its own process: node release-cache-adopter.mjs <release> <cache> <digest>
import { cacheRelease } from "@fabric/client/release/cache";
import { publisher } from "./release-fixture.mjs";

const [source, cache, digest] = process.argv.slice(2);
try {
  await cacheRelease(source, { cache, pins: [{ publisher, artifactManifest: digest }] });
  console.log("ok");
} catch (error) {
  console.log(`refused ${error.kind ?? error.code ?? error.message}`);
}
