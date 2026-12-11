import { parseMount } from "@fabric/contract";
import type { Mount } from "@fabric/contract";

export const processMountRefusal = "A workspace command runs as a native process and cannot mount an export. Mounts work in guest jobs (fabric run, fabric batch).";

export function parseMountArgument(argument: string): Mount {
  const separator = argument.indexOf(":");
  const rest = argument.slice(separator + 1);
  const marked = /:(ro|rw)$/.exec(rest);
  const at = marked ? rest.slice(0, -marked[0].length) : rest;
  const [name, snapshot, extra] = argument.slice(0, separator).split("@");
  if (separator < 1 || extra !== undefined) throw new TypeError("Use --mount EXPORT[@SNAPSHOT]:/guest/path[:ro|rw]");
  const mode = marked?.[1] ?? (snapshot === undefined ? "rw" : "ro");
  const mount = parseMount({ export: name, at, mode, ...(snapshot !== undefined && { snapshot }) });
  if (!mount.ok) throw new TypeError(`Use --mount EXPORT[@SNAPSHOT]:/guest/path[:ro|rw]. ${mount.error.message}`);
  return mount.value;
}
