export function select(changedPaths) {
  const checks = new Set();
  for (const path of changedPaths) {
    if (path === "native/span/test/two-host/fd0-kind.sh") checks.add("stdin");
    else if (path === "scripts/measure-span/relay/producer.sh") checks.add("relay");
    else return ["stdin", "relay"];
  }
  return [...checks];
}
