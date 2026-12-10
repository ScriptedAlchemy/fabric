import { federationDirectory, federationStatus } from "../scripts/federation-inputs.mjs";

const status = await federationStatus();
if (status === "stale") {
  throw new Error(`Stale federation build at ${federationDirectory}. Run npm run build to refresh it.`);
}

export const needsFederationBuild = status === "missing" ? "needs a built checkout: run npm run build" : false;

export { federationDirectory };
