export async function verify(federation, expected, mode) {
  const results = [];
  for (const lang of ["python", "node"]) {
    const prefix = lang + "_service/";
    let vm;
    try {
      if (mode === "resume") {
        const state = await federation.loadRemote(prefix + "state");
        vm = await state.resume();
      } else if (mode === "launch") {
        const startup = await federation.loadRemote(prefix + "startup");
        vm = await startup.launch({ cpus: 2, memoryMiB: 512 });
      } else if (mode === "layer") {
        const machine = await federation.loadRemote(prefix + "machine");
        const startup = await federation.loadRemote(prefix + "startup");
        vm = await machine.boot({ cpus: 2, memoryMiB: 512 });
        await startup.install(vm);
        const loader = "/runtime/lib/ld-linux-aarch64.so.1";
        const args = lang === "python" ? ["/runtime/bin/python3.11", "-S", "-c", "print(6*7)"]
          : ["/runtime/bin/node", "--jitless", "-p", "6*7"];
        const result = await vm.exec(loader, ["--library-path", "/runtime/lib", ...args], { env: { PYTHONHOME: "/runtime" } });
        if (result.exitCode !== 0 || result.stdout.trim() !== "42") throw new Error(result.stderr || result.stdout);
        results.push({ runtime: lang, stdout: result.stdout.trim() });
        continue;
      } else {
        throw new Error("Unknown mode " + mode);
      }
      for (let index = 0; index < 2; index++) {
        const response = await vm.fetch("http://127.0.0.1:8080/");
        const data = await response.json();
        const old = expected[lang];
        const same = data.instance === old.instance;
        if (!response.ok || data.runtime !== lang || same !== (mode === "resume") ||
            (same && data.pid !== old.pid) || data.calls !== (same ? old.calls : 0) + index + 1) {
          throw new Error("Unexpected service response: " + JSON.stringify(data));
        }
        results.push(data);
      }
    } finally {
      await vm?.stop();
    }
  }
  return results;
}
