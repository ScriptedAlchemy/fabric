export function checkHostCount(hosts: unknown) {
  if (hosts !== undefined && hosts !== 1 && hosts !== "auto") {
    throw new TypeError("A provider runs each job on one machine");
  }
}
