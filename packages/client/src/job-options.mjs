export const jobFields = ["cpus", "memoryMiB", "input", "env", "cwd", "user"];

export function checkHostCount(hosts) {
  if (hosts !== undefined && hosts !== 1 && hosts !== "auto") {
    throw new TypeError("A provider runs each job on one machine");
  }
}

export function checkRunOptions(options) {
  checkHostCount(options.hosts);
  const unsupported = Object.keys(options).find(
    key => !jobFields.includes(key) && !["hosts", "signal", "onEvent", "cancelAndWait"].includes(key),
  );
  if (unsupported) throw new TypeError(`Unsupported job option: ${unsupported}`);
}
