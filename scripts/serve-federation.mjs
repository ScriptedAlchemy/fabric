import { serve } from "../federation/serve.mjs";

const { origin } = await serve(process.env.UNKERNEL_BUILD_DIR ?? "dist", {
  port: Number(process.env.PORT ?? 4173),
});

console.log(`${origin}/\nBrowser remote: ${origin}/web/mf-manifest.json\nNode remote: ${origin}/node/mf-manifest.json`);
