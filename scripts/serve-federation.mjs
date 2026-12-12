import { serve } from "@fabric/provider/serve";
import { federationDirectory } from "./federation-inputs.mjs";

const { origin } = await serve(federationDirectory, {
  port: Number(process.env.PORT ?? 4173),
});

console.log(`${origin}/\nBrowser remote: ${origin}/web/mf-manifest.json\nNode remote: ${origin}/node/mf-manifest.json`);
