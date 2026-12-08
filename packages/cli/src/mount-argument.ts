import { parseExportName } from "@fabric/contract";
import type { Mount } from "@fabric/contract";

export const processMountRefusal = "A workspace command runs as a native process and cannot mount an export. Mounts work in guest jobs (fabric run, fabric batch).";

export function parseMountArgument(argument: string): Mount {
  const separator = argument.indexOf(":");
  const rest = argument.slice(separator + 1);
  const marked = /:(ro|rw)$/.exec(rest);
  const at = marked ? rest.slice(0, -marked[0].length) : rest;
  const mode = marked?.[1] === "ro" ? "ro" : "rw";
  const name = parseExportName(argument.slice(0, separator));
  if (separator < 1 || !name.ok || !at.startsWith("/") || at.length < 2 || at.includes("\0") || (marked && marked[1] !== "ro" && marked[1] !== "rw")) {
    throw new TypeError("Use --mount EXPORT:/guest/path, --mount EXPORT:/guest/path:ro, or --mount EXPORT:/guest/path:rw");
  }
  return { export: name.value, at: `/${at.slice(1)}`, mode };
}
