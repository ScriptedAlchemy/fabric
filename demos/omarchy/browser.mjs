import { createInstance } from "@module-federation/enhanced/runtime";

const form = document.querySelector("form"), input = form.querySelector("input");
const button = form.querySelector("button"), output = document.querySelector("pre");
const host = createInstance({ name: "omarchy_browser_shell", remotes: [
  { name: "omarchy_installer", entry: new URL("/web/mf-manifest.json", location.href).href, type: "module" },
] });
try {
  const { launch, shell, launchDesktop, domButtonToLinux, domCodeToLinux } = await host.loadRemote("omarchy_installer/startup");
  const image = new URLSearchParams(location.search).get("desktop");
  if (image) {
    const canvas = document.querySelector("canvas");
    form.hidden = true;
    document.title = document.querySelector("h1").textContent = "Omarchy desktop";
    output.textContent = "Starting Hyprland…";
    const vm = await launchDesktop({ image: new URL(image, location.href).href, width: canvas.width, height: canvas.height });
    canvas.hidden = false;
    const ev = vm.evdev;
    for (const type of ["keydown", "keyup"]) canvas.addEventListener(type, event => {
      const code = domCodeToLinux(event.code);
      if (code !== undefined) {
        event.preventDefault();
        if (!event.repeat) ev.key(code, type === "keydown");
      }
    });
    canvas.addEventListener("blur", () => ev.releaseAll());
    canvas.addEventListener("pointermove", event => {
      const bounds = canvas.getBoundingClientRect();
      ev.moveTo((event.clientX - bounds.left) / bounds.width, (event.clientY - bounds.top) / bounds.height);
    });
    for (const type of ["pointerdown", "pointerup"]) canvas.addEventListener(type, event => {
      const code = domButtonToLinux(event.button);
      if (type === "pointerdown") {
        canvas.focus();
        canvas.setPointerCapture(event.pointerId);
      }
      if (code !== undefined) ev.tabletButton(code, type === "pointerdown");
    });
    canvas.addEventListener("contextmenu", event => event.preventDefault());
    canvas.addEventListener("wheel", event => {
      event.preventDefault();
      ev.tabletWheel(-Math.sign(event.deltaY));
    }, { passive: false });
    const ctx = canvas.getContext("2d");
    let frame;
    function draw() {
      vm.gl.gpu.drawFrame(ctx);
      frame = requestAnimationFrame(draw);
    }
    draw();
    addEventListener("pagehide", () => { cancelAnimationFrame(frame); void vm.stop(); }, { once: true });
    canvas.focus();
    output.textContent = "";
  } else {

    const vm = await launch({ iso: new URL("/omarchy-4.5.0-aarch64.iso", location.href).href });
    addEventListener("pagehide", () => { void vm.stop(); }, { once: true });
    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (button.disabled) return;
      button.disabled = true;
      try {
        const { stdout, stderr, exitCode } = await shell(vm, ["-c", input.value]);
        output.textContent = stdout + stderr + (exitCode ? "\nExit " + exitCode : "");
      } catch (error) {
        output.textContent = error.message;
      } finally {
        button.disabled = false;
        input.focus();
      }
    });
    button.disabled = false;
    form.requestSubmit();
  }
} catch (error) {
  output.textContent = error.message;
}
