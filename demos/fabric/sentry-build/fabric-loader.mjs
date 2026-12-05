import { appendFileSync } from "node:fs";
import { threadId } from "node:worker_threads";

async function resolveLoader(kind) {
  switch (kind) {
    case "catalog":
      return [(await import("./build-utils/po-catalog-loader.ts")).default, {}];
    case "grammar":
      return [(await import("./build-utils/peggy-loader.ts")).default, {}];
    case "mdx": {
      const { remarkPlugins, rehypePlugins } = await import("./build-utils/mdx-plugins.ts");
      return [(await import("@mdx-js/loader")).default, { remarkPlugins, rehypePlugins }];
    }
    default:
      throw new Error(`Unexpected loader kind: ${kind}`);
  }
}

export default function dispatch(...args) {
  const done = this.async();
  const { kind } = this.getOptions();
  const trace = process.env.FABRIC_LOADER_TRACE;
  if (trace) {
    appendFileSync(trace, JSON.stringify({ kind, threadId, bytes: Buffer.byteLength(args[0]) }) + "\n");
  }
  resolveLoader(kind).then(([loader, options]) => {
    const context = Object.create(this);
    context.getOptions = () => options;
    let callback = false;
    context.async = () => { callback = true; return done; };
    context.callback = (...values) => { callback = true; done(...values); };
    const result = loader.call(context, ...args);
    if (!callback) return Promise.resolve(result).then(output => done(null, output));
  }).catch(done);
}
