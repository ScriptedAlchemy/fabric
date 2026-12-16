export const dashboardStyle = `
:root {
  color-scheme: dark; font: 14px/1.5 system-ui, sans-serif; font-variant-numeric: tabular-nums;
  --bg: #101114; --panel: #17181d; --line: #2d2e35; --muted: #a5a8b5; --fg: #f1f2f5;
  --accent: #a4b5ff; --blue: #849bff; --select: #22283e; --hover: #1c1e25;
  --mono: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;
  background: var(--bg); color: var(--fg);
}
* { box-sizing: border-box; min-width: 0 }
[hidden] { display: none !important }
body, h1, h2, h3, p, pre, dl, dd { margin: 0 }
body { overflow-wrap: anywhere }
main, .bar { width: min(1260px, 92%); margin: auto }
header { border-bottom: 1px solid var(--line) }
.bar, .row, .group { display: flex; flex-wrap: wrap; align-items: center; gap: 10px }
.bar, .row { justify-content: space-between }
.bar { min-height: 62px; padding-block: 12px }
.brand { font-size: 18px; letter-spacing: -.5px; font-weight: 660 }
.brand svg { width: 26px; height: 26px; fill: var(--blue); stroke: none }
#fleet { color: #d4d6df; font-size: 14px; font-weight: 450; letter-spacing: 0 }
#fleet::before { content: "/"; margin-inline: 5px 16px; color: #70717c }
#time, .bar label { color: var(--muted); font-size: 12px }
svg { width: 16px; height: 16px; stroke: currentColor; fill: none; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round }
button, input, select {
  font: 13px/1.5 system-ui, sans-serif; border: 1px solid #383a43; border-radius: 6px; background: var(--panel);
  color: inherit; padding: 7px 11px; max-width: 100%; min-height: 34px;
}
button, label, .search { display: inline-flex; align-items: center; gap: 7px }
button, select, summary, label { cursor: pointer }
button { font-weight: 510 }
button:hover, select:hover { background: #282a32; border-color: #52545d }
button:disabled { cursor: wait; opacity: .75 }
:focus-visible { outline: 2px solid var(--blue); outline-offset: -2px }
#auto { appearance: none; margin: 0; min-height: 0; width: 28px; height: 16px; padding: 2px; background: #545663; border: 0; border-radius: 20px; cursor: pointer }
#auto::before { content: ""; display: block; background: white; width: 12px; height: 12px; border-radius: 50% }
#auto:checked { background: #5574ed }
#auto:checked::before { transform: translateX(12px) }
#auto:focus-visible { outline-offset: 3px }
.controls { gap: 18px }
h1 { font-size: 26px; letter-spacing: -.75px; font-weight: 600 }
h2, #detail h3 { font-size: 17px; letter-spacing: -.3px; font-weight: 590 }
h3 { font-size: 15px }
small, dt, .muted, footer { color: var(--muted); font-size: 13px }
main > section { margin-top: 26px }
.stack > * + * { margin-top: 12px }
.row > h1 { margin-bottom: 6px }
.panel { border: 1px solid var(--line); border-radius: 9px }
.pad { padding: 18px }
#summary { display: grid; grid-template-columns: repeat(4,1fr); padding-block: 17px; border-block: 1px solid var(--line) }
#summary div { padding-inline: 24px; border-left: 1px solid var(--line) }
#summary div:first-child { border: 0; padding-left: 0 }
#summary dt { display: flex; align-items: center; gap: 8px }
#summary dd { font-size: 27px; font-weight: 540; letter-spacing: -.6px; margin-top: 3px }
#summary small { font-size: 15px; letter-spacing: 0; font-weight: 450 }
.state { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 510; color: var(--accent) }
.state::before { content: ""; background: currentColor; border-radius: 50%; flex: none; width: 7px; height: 7px }
.live { color: #8fcbff }
.live::before { background: transparent; width: 8px; height: 8px; border: 2px solid; border-right-color: transparent }
@media (prefers-reduced-motion: no-preference) {
  .live::before { animation: spin 1.4s linear infinite }
  @keyframes spin { to {transform:rotate(360deg)} }
  button, #auto::before { transition: background-color .15s, transform .15s }
}
.warn { color: #f4c67c }
.bad { color: #ff9497 }
.note, .error:not(:empty) { padding: 10px 12px; background: #2a231a; border-left: 2px solid #e4ab58; color: #f4cd93; font-size: 13px }
.note p + p { margin-top: 4px }
.error:empty { display: none }
.error:not(:empty), .note.bad { color: #ffadb0; background: #2e1c23; border-color: #ee797e }
code, pre, .id { font: 13px/1.6 var(--mono) }
code { color: #c4cfff; user-select: all }
.command { display: flex; align-items: center; gap: 10px; justify-content: space-between; background: #090a0e; border: 1px solid var(--line); padding: 9px 10px 9px 14px; border-radius: 7px }
.command button { flex: none }
.command code::before { content: "$ "; color: #777d92; user-select: none }
#setup { margin-top: 18px }
#setup .steps { display: grid; grid-template-columns: 1fr 1fr; gap: 28px; margin-top: 18px }
#setup h3 span { font: 13px var(--mono); color: var(--accent); margin-right: 10px }
#guide { background: var(--panel); padding: 15px 18px; border-radius: 8px }
#machine-list { margin-top: 22px }
#columns, #machines summary {
  display: grid; align-items: center; grid-template-columns: 1.25fr .9fr .8fr 1fr 1.25fr 1.2fr 10px; gap: 16px;
  padding: 12px 15px; border-bottom: 1px solid var(--line); font-size: 13px;
}
#columns { color: var(--muted); font-size: 12px; background: var(--panel); padding-block: 9px; border-radius: 6px 6px 0 0 }
#machines summary:hover, #machines details[open] summary { background: var(--hover) }
#machines summary::-webkit-details-marker { display: none }
#machines summary::after { content: ""; width: 6px; height: 6px; border: solid var(--muted); border-width: 0 1.5px 1.5px 0; transform: rotate(45deg) }
#machines details[open] summary::after { transform: rotate(225deg) }
#machines summary > :first-child { font-size: 14px; font-weight: 560 }
#machines summary small { display: block; font-size: 12px; font-weight: 400 }
#machines .reason { grid-column: span 4 }
.host-data { padding: 14px 16px; background: var(--panel); border-bottom: 1px solid var(--line); font-size: 13px }
.host-data .id { user-select: all }
.slots { display: flex; align-items: center; gap: 12px }
meter { width: 52%; height: 12px; appearance: none; background: transparent }
meter::-webkit-meter-bar { border: 0; background: #363842; height: 5px }
meter::-moz-meter-bar { background: var(--blue) }
meter::-webkit-meter-optimum-value { background: var(--blue) }
#scope { font-size: 12px }
#workspace { display: grid; grid-template-columns: 44% 56%; overflow: hidden }
#jobs { max-height: 540px; overflow: auto }
#jobs button {
  width: 100%; display: grid; grid-template-columns: 1.1fr 1fr auto; text-align: left; align-items: center;
  padding: 11px 16px; gap: 10px; background: transparent; border: 0; border-top: 1px solid var(--line); border-radius: 0;
}
#jobs button:hover { background: var(--hover) }
#jobs button[aria-pressed=true] { background: var(--select); box-shadow: inset 3px 0 var(--blue) }
#jobs small { display: block; font-weight: 400; font-size: 12px }
#jobs .state { justify-self: end }
.search { flex: 1; position: relative }
.search svg { position: absolute; left: 10px; color: var(--muted) }
#filter { width: 100%; padding-left: 32px }
#filter::placeholder { color: var(--muted) }
#count { font-size: 12px }
#reset { border: none; padding: 0; min-height: 0; background: none; color: var(--accent) }
#detail { border-left: 1px solid var(--line); scroll-margin-top: 12px; background: #141519 }
#detail .id { user-select: all; font-size: 12px }
#facts { display: grid; grid-template-columns: minmax(74px, auto) 1fr; gap: 5px 15px; font-size: 13px }
pre {
  white-space: pre-wrap; tab-size: 4; background: #090a0e; color: #e2e4ee; border: 1px solid #24252b;
  border-radius: 6px; padding: 14px; max-height: 300px; overflow: auto; margin-top: 7px;
}
.log { min-height: 92px }
#raw summary { color: var(--accent); padding-block: 4px; font-size: 13px }
#raw pre { background: var(--panel) }
.disk-row { display: grid; grid-template-columns: 1fr 1fr auto; align-items: center; gap: 10px; padding: 9px 0; border-top: 1px solid var(--line) }
footer { padding: 22px 0 40px; font-size: 12px }
@media (min-width: 961px) {
  #machines :is(.cpus,.memory,.backends,.slots) small {
    position: absolute; width: 1px; height: 1px; clip-path: inset(50%); overflow: hidden;
  }
}
@media (max-width: 960px) {
  #workspace { grid-template-columns: 1fr }
  #detail { border-left: 0; border-top: 1px solid var(--line) }
  #jobs { max-height: 280px }
  #columns { display: none }
  #machines summary { grid-template-columns: 1fr 1fr 1fr 10px; gap: 10px; padding-inline: 0 }
  #machines summary::after { grid-column: 4; grid-row: 1 }
  #machines .runtimes { grid-column: 3; grid-row: 1 }
  #machines .cpus { grid-column: 1 }
  #machines .reason { grid-column: 1 / -1 }
  #machines .slots { display: block }
  .slots meter { width: 95%; display: block }
  #summary div { padding-inline: 12px }
  #summary dt svg { display: none }
}
@media (max-width: 650px) {
  .bar, main { width: 92% }
  #time { flex: 1 1 auto }
  .controls { width: 100%; gap: 10px }
  #summary { grid-template-columns: 1fr 1fr; gap: 15px 0 }
  #summary div:nth-child(odd) { padding-left: 0; border: none }
  #summary dd { font-size: 23px }
  #summary small { font-size: 14px }
  #setup .steps { grid-template-columns: 1fr }
  .pad { padding: 14px }
  #machines summary { grid-template-columns: 1fr 1fr 12px }
  #machines summary::after { grid-column: 3 }
  #machines .slots { grid-column: 1 / -1 }
  #machines .runtimes { grid-column: 1 / -1; grid-row: 4 }
  #machines .runtimes small { display: inline; margin-left: 6px }
  #machines .slots small { display: inline }
  .slots meter { width: 100% }
  #jobs button { grid-template-columns: 1fr auto; gap: 4px 8px }
  #jobs .state { grid-column: 2; grid-row: 1 }
  #jobs .where { grid-column: 1 / -1; display: flex; justify-content: space-between; gap: 10px }
  #jobs .where small { flex: none }
  #facts { gap: 6px 9px }
  #state { max-width: 43% }
  h1 { font-size: 22px }
}
`;

const icon = (path: string) => `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${path}"/></svg>`;

const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Fabric · Fleet dashboard</title>
<style>${dashboardStyle}</style></head>
<body>
<header><div class="bar">
  <div class="brand group">${icon("M1 7 12 1 23 7 12 13ZM1 10 12 16 23 10V14L12 20 1 14ZM1 17 8 21V24L1 20Z")}Fabric<span id="fleet">Local</span></div>
  <div class="controls group"><span id="time">Connecting…</span>
    <label><input id="auto" type="checkbox" checked>Auto · 5s</label>
    <button id="refresh">${icon("M20 11a8 8 0 1 0-2 6M20 4v7h-7")}Refresh</button>
  </div>
</div></header>
<main>
  <section class="stack" aria-labelledby="title">
    <div class="row"><h1 id="title">Fleet overview</h1>
      <button id="add" aria-controls="guide" aria-expanded="false" hidden>${icon("M12 5v14M5 12h14")}Add machine</button>
    </div>
    <div id="guide" class="stack" hidden>
      <h3>Add a provider from your terminal</h3>
      <p>Run <code>fabric add HOST</code> on the seed. Replace HOST with a trusted SSH alias. Run <code>fabric status</code> to check the new provider.</p>
      <p class="muted">To find a nearby machine, run <code>fabric add --available</code> there and <code>fabric discover</code> on the seed. Verify its full ID before pairing.</p>
    </div>
    <div class="error" id="machine-error" role="alert"></div>
    <dl id="summary" hidden>
      <div><dt>${icon("M3 3h18v7H3zM3 14h18v7H3zM6 6.5h1M6 17.5h1")}Machines</dt><dd id="ready"></dd></div>
      <div><dt>${icon("M5 5h14v14H5zM9 9h6v6H9zM9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3")}CPUs offered</dt><dd id="cores"></dd></div>
      <div><dt>${icon("M2 5h20v12H2zM6 9v4M10 9v4M14 9v4M18 9v4M5 17v2M9 17v2M15 17v2M19 17v2")}Memory offered</dt><dd id="memory"></dd></div>
      <div><dt>${icon("M3 4h7v7H3zM14 4h7v7h-7zM3 15h7v6H3zM14 15h7v6h-7z")}Slots reserved</dt><dd id="reserved"></dd></div>
    </dl>
    <div id="machine-list" class="stack" hidden>
      <div class="row"><h2>Machines</h2><small id="free"></small></div>
      <div>
        <div id="columns" aria-hidden="true"><span>Machine</span><span>State</span><span>CPUs offered</span><span>Memory offered</span><span>Slots reserved</span><span>Backends</span></div>
        <div id="machines"></div>
      </div>
      <p id="scope" class="muted">Totals cover ready providers. Each guest must fit one machine. Offers reflect scheduling limits and memory headroom. Host CPU includes all processes and appears after two samples.</p>
    </div>
    <div id="setup" hidden>
      <p id="message" class="muted"></p>
      <div class="steps">
        <div class="stack"><h3><span>01</span>Start a new fleet</h3>
          <p class="muted">Use another terminal on this machine. For an existing fleet, check <code>fabric service status</code> first.</p>
          <div class="command"><code>fabric init --name alpha</code><button>Copy</button></div>
        </div>
        <div class="stack"><h3><span>02</span>Add another machine</h3>
          <p class="muted">Use a trusted SSH alias in place of HOST. Check that both machines appear here or run <code>fabric status</code>.</p>
          <div class="command"><code>fabric add HOST</code><button>Copy</button></div>
        </div>
      </div>
    </div>
  </section>
  <section class="stack" aria-labelledby="jobs-heading">
    <div class="row"><h2 id="jobs-heading">Jobs</h2><span class="muted">Submitted from this Fabric home</span></div>
    <div id="job-error" class="error" role="alert"></div>
    <div class="panel pad stack" id="first-run" hidden>
      <h3>Try a Linux guest</h3>
      <p id="hint" class="muted"></p>
      <div class="command"><code id="example"></code><button>Copy</button></div>
    </div>
    <div id="workspace" class="panel" hidden>
      <div>
        <div class="pad stack">
          <div class="group">
            <label class="search">${icon("M18 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M16 16l5 5")}<input id="filter" type="search" placeholder="Find jobs" aria-label="Filter jobs by program, machine, ID or state"></label>
            <select id="state" aria-label="Job status"><option value="all">All jobs</option><option value="active">Active</option><option value="issues">Needs attention</option><option value="succeeded">Succeeded</option></select>
          </div>
          <div class="row"><small id="count" role="status"></small><button id="reset" hidden>Clear filters</button></div>
        </div>
        <div id="jobs"></div>
      </div>
      <section id="detail" class="pad stack" tabindex="-1" aria-label="Selected job" hidden>
        <div class="row"><h3 id="program"></h3><span id="outcome" role="status"></span></div>
        <div class="row"><small id="started"></small><small class="id" id="job-id"></small></div>
        <div id="problem" role="status" class="note bad" hidden></div>
        <dl id="facts"></dl>
        <div id="notice" class="note" hidden></div>
        <div>
          <div class="row"><b>Logs</b><small>Combined stdout and stderr</small></div>
          <div id="clipped" class="warn" hidden>Clipped at 1 MiB. Only the beginning was retained.</div>
          <div class="error" id="log-error" role="alert"></div>
          <pre tabindex="0" class="log" id="output" aria-label="Job output"></pre>
        </div>
        <details id="raw"><summary>Receipt and resource request</summary><pre tabindex="0" id="json"></pre></details>
      </section>
      <p class="muted pad" id="no-match" hidden>No matching jobs. Clear the filters to see all jobs.</p>
    </div>
  </section>
  <section class="stack" aria-labelledby="disk-heading">
    <div class="row"><h2 id="disk-heading">Local storage</h2><button id="usage">Calculate usage</button></div>
    <div id="disk-error" class="error" role="alert"></div>
    <div id="storage" class="stack"><p class="muted">Check space used by this Fabric home, including environments, history and cached images.</p></div>
  </section>
  <footer>Read-only · Keep this URL and job output private. Stop the dashboard with Ctrl+C in the terminal.</footer>
</main>`;

export const dashboardScript = String.raw`
const el = id => document.getElementById(id)
const token = location.hash.slice(1)
const clock = date => new Date(date).toLocaleTimeString()
const count = (n, noun, plural=noun+"s") => n+" "+(n===1 ? noun : plural)
const text = (tag, value, cls="") => {
  const node = document.createElement(tag)
  node.textContent = value
  node.className = cls
  return node
}
function bytes(n) {
  if (n < 1024) return n+" B"
  const i = Math.min(4, Math.floor(Math.log(n)/Math.log(1024)))
  return Number((n / 1024**i).toFixed(2))+" "+["B","KiB","MiB","GiB","TiB"][i]
}
const memory = n => bytes(n*1024**2)
function duration(ms) {
  if (ms < 1000) return Math.max(0, Math.round(ms))+" ms"
  if (ms < 60000) return (ms/1000).toFixed(1)+" s"
  const minutes = Math.floor(ms/60000)
  return (minutes >= 60 ? Math.floor(minutes/60)+"h " : "")+minutes%60+"m "+Math.floor(ms/1000)%60+"s"
}
async function request(path) {
  const reply = await fetch("/"+path, {method:"POST", headers:{Authorization:"Bearer "+token}})
  if (reply.status === 401) {
    el("auto").checked = false
    throw Error("Open the full private URL printed by fabric dashboard.")
  }
  if (!reply.ok) throw Error((await reply.json()).error || "Request failed ("+reply.status+").")
  return reply
}

document.addEventListener("click", async event => {
  const button = event.target.closest(".command button")
  if (!button) return
  const code = button.previousElementSibling
  try {
    await navigator.clipboard.writeText(code.textContent)
    button.textContent = "Copied"
  } catch {
    window.getSelection().selectAllChildren(code)
    button.textContent = "Copy manually"
  }
  setTimeout(() => { button.textContent = "Copy" }, 2000)
})

el("add").onclick = () => {
  el("guide").hidden = !el("guide").hidden
  el("add").setAttribute("aria-expanded", String(!el("guide").hidden))
}

let machines = [], jobs = [], selected = "", pinned = "", lastJobs
function firstRun() {
  const fleet = machines.some(m => m.state === "ready")
  el("example").textContent = fleet ? "fabric run --preset fleet --no-project uname -sm" : "fabric run --no-project uname -sm"
  el("hint").textContent = "In another terminal, start a Linux guest "+(fleet ? "on a compatible provider" : "on this machine")+
    " without sharing project files. Its placement and output will appear here."
}
function metric(value, label, cls) {
  const item = text("span", value, cls)
  item.append(text("small", label))
  return item
}
function showMachines(data) {
  machines = data.machines
  const ready = machines.filter(m => m.state === "ready")
  const total = key => ready.reduce((sum, m) => sum+m[key], 0)
  const free = total("freeSlots"), slots = total("slots")
  el("fleet").textContent = data.name || "Local"
  el("title").textContent = machines.length ? "Fleet overview" : "Connect a provider"
  el("summary").hidden = el("machine-list").hidden = el("add").hidden = !machines.length
  if (!machines.length) {
    el("guide").hidden = true
    el("add").setAttribute("aria-expanded","false")
  }
  el("ready").replaceChildren(String(ready.length), text("small", " of "+machines.length+" ready"))
  el("cores").textContent = ready.length ? total("freeCores") : "Unknown"
  const [amount, unit] = memory(total("freeMemoryMiB")).split(" ")
  el("memory").replaceChildren(ready.length ? amount : "Unknown", text("small", ready.length ? " "+unit : ""))
  el("reserved").replaceChildren(ready.length ? String(slots-free) : "Unknown", text("small", ready.length ? " / "+slots : ""))
  el("free").textContent = ready.length ? count(free,"free job slot") : "No ready providers"
  el("message").textContent = data.message || "No machines connected. Check fabric service status or initialize a new fabric."
  el("setup").hidden = machines.length > 0
  el("scope").hidden = !ready.length
  firstRun()

  const grid = el("machines")
  const expanded = new Set(Array.from(grid.querySelectorAll("details[open]"), d => d.dataset.id))
  const focus = document.activeElement.closest("#machines details")?.dataset.id
  grid.replaceChildren()
  for (const m of machines) {
    const host = document.createElement("details")
    host.dataset.id = m.id
    host.open = expanded.has(m.id)
    const summary = document.createElement("summary")
    const content = text("div", "", "host-data stack")
    const available = m.state === "ready"
    summary.append(metric(m.name, available ? [m.platform, m.architecture].join(" · ") : "Provider"),
      text("span", available ? "Ready" : "Unreachable", available ? "state" : "state bad"))
    if (available) {
      const reserved = m.slots-m.freeSlots
      const slotCount = metric(reserved+" / "+m.slots, " slots reserved", "slots")
      const bar = document.createElement("meter")
      bar.max = m.slots
      bar.value = reserved
      bar.setAttribute("aria-label", m.name+" reserved job slots")
      slotCount.append(bar)
      summary.append(metric(m.freeCores, m.hostCpuPercent == null ? "CPUs offered" : "CPUs offered · host "+m.hostCpuPercent+"% busy", "cpus"), metric(memory(m.freeMemoryMiB), "Memory offered","memory"), slotCount,
        metric(m.backends.join(", "), m.unavailable.length ? count(m.unavailable.length,"backend")+" unavailable" : "Backends",
          m.unavailable.length ? "runtimes" : "runtimes backends"))
      content.append(text("p", "Per-guest limits · "+count(m.cores,"CPU")+" · "+memory(m.maxGuestMemoryMiB)+" memory"),
        text("p", "Trusted host workspaces · "+(m.workspaces.join(", ") || "None")))
      if (m.nativeAdmissionRefusal) content.append(text("p", "Native jobs blocked · "+m.nativeAdmissionRefusal, "note"))
      for (const issue of m.unavailable) {
        content.append(text("p", [issue.kind+" unavailable", issue.why, issue.fix].filter(Boolean).join(" · "), "note"))
      }
      const command = text("div", "", "command")
      const alias = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(m.name) && machines.filter(other => other.name === m.name).length === 1
      command.append(text("code", "fabric run --on "+(alias ? m.name : m.id)+" --no-project uname -sm"), text("button", "Copy"))
      content.append(command)
      content.append(text("p", "Offer sampled "+new Date(m.sampledAt).toLocaleString(), "muted"))
    } else {
      summary.append(text("span", [m.why, m.fix].filter(Boolean).join(" · "), "reason"))
    }
    content.append(text("p", m.id, "id muted"))
    host.append(summary, content)
    grid.append(host)
    if (focus === m.id) summary.focus({preventScroll:true})
  }
  list()
}

const active = job => job.finished == null
const issue = job => !active(job) && job.state !== "succeeded"
const elapsed = job => duration((job.finished ?? lastJobs)-job.started)
const placement = job => machines.find(m => m.id === job.placement)?.name ?? job.placement
function jobLabel(job) {
  if (job.state === "queued" && !active(job)) return "Queue expired"
  return job.state.charAt(0).toUpperCase()+job.state.slice(1)
}
function list(refreshLogs=false) {
  const filter = el("filter").value.trim().toLowerCase()
  const state = el("state").value
  const visible = jobs.filter(job => {
    if (state === "active" && !active(job) || state === "issues" && !issue(job) || state === "succeeded" && job.state !== state) return false
    return [job.id,job.program,job.mode,job.state,jobLabel(job),job.placement,placement(job),job.problem].join(" ").toLowerCase().includes(filter)
  })
  const showing = visible.length === jobs.length ? "" : visible.length+" of "
  el("count").textContent = showing+count(jobs.length,"job")+" · "+jobs.filter(active).length+" active · "+count(jobs.filter(issue).length,"issue")
  el("reset").hidden = !filter && state === "all"
  el("no-match").hidden = visible.length > 0
  const job = visible.find(j => j.id === pinned) ?? visible[0]
  const rows = el("jobs")
  const scroll = rows.scrollTop
  const focus = rows.contains(document.activeElement) ? document.activeElement.dataset.id : null
  rows.replaceChildren()
  for (const j of visible) {
    const item = text("button", "")
    item.dataset.id = j.id
    item.setAttribute("aria-pressed", String(job === j))
    item.append(metric(j.program, j.id.slice(0,12)), metric(placement(j), elapsed(j), "where"),
      text("span", jobLabel(j), "state"+(active(j) ? " live" : issue(j) ? " bad" : "")))
    item.onclick = () => {
      pinned = j.id
      list()
      if (matchMedia("(max-width: 960px)").matches) el("detail").focus()
    }
    rows.append(item)
    if (focus === j.id) item.focus({preventScroll:true})
  }
  rows.scrollTop = scroll
  if (job?.id !== selected) {
    revision++
    complete = false
    selected = job?.id
    el("detail").hidden = !job
    el("raw").open = false
    el("log-error").textContent = ""
    el("output").textContent = "Loading output…"
    refreshLogs = true
  }
  if (job && refreshLogs && !complete) logs(job)
  if (job) details(job)
}

function details(job) {
  el("program").textContent = job.program
  el("job-id").textContent = job.id
  el("started").textContent = "Started "+new Date(job.started).toLocaleString()+" · "+elapsed(job)+" elapsed"
  el("outcome").className = "state"+(active(job) ? " live" : issue(job) ? " bad" : "")
  el("outcome").textContent = jobLabel(job)+(job.exitCode == null ? "" : " · Exit "+job.exitCode)
  el("problem").hidden = !job.problem
  el("problem").textContent = job.problem ?? ""

  const facts = el("facts")
  facts.replaceChildren()
  const fact = (label, value) => facts.append(text("dt", label), text("dd", value))
  const receipt = job.receipt
  const target = !receipt && (["starting","refused","queued","failed","unknown"].includes(job.state) || job.placement === job.mode)
  if (job.state === "admitted") fact("Progress", "The provider accepted the job. Waiting for the guest to boot.")
  if (job.state === "cancelling") fact("Progress", "Cancellation requested. Waiting for the job to stop.")
  fact(target ? "Target" : "Placement", [placement(job),job.mode !== job.placement && job.mode,receipt?.backend?.kind].filter(Boolean).join(" · "))
  fact("Reason", job.reason)
  if (job.network) fact("Network", job.network)
  const request = job.requested
  if (request?.cpus || request?.memoryMiB) {
    fact("Requested", [request.cpus && count(request.cpus,"CPU"), request.memoryMiB && memory(request.memoryMiB)].filter(Boolean).join(" · "))
  }
  const observed = receipt?.placement
  if (observed && !job.resources?.length) fact("Guest saw", count(observed.onlineCpus,"CPU")+" · "+memory(observed.memoryMiB))
  if (receipt?.timings) {
    const t = receipt.timings
    fact("Timings", "Queue "+duration(t.queuedMs)+" · Boot "+duration(t.bootMs)+" · Run "+duration(t.execMs)+" · Stop "+duration(t.stopMs))
  }
  const notes = []
  for (const host of job.resources ?? []) {
    const values = [host.backend !== receipt?.backend?.kind && host.backend, host.cpus && count(host.cpus,"vCPU"), host.memoryMiB && memory(host.memoryMiB),
      host.processes != null && count(host.processes,"process","processes"), host.cpuMs != null && duration(host.cpuMs)+" CPU time"]
    if (!receipt?.timings && host.execMs != null) values.push(duration(host.execMs)+" execution")
    fact(receipt?.kind === "guest" ? "Guest saw" : host.provider, values.filter(Boolean).join(" · "))
  }
  if (job.remoteProcesses != null) fact("Remote", count(job.remoteProcesses,"process","processes"))
  if (receipt?.kind === "span") {
    for (const m of receipt.members) {
      if (!job.resources?.length) fact(m.provider.name, count(m.processes,"process","processes")+(m.backend ? " · "+m.backend.kind : ""))
      if (m.warning) notes.push(m.provider.name+" · "+m.warning)
    }
  }
  if (job.state === "queued" && !active(job)) notes.push("No provider admitted this job before its deadline. Check capacity or allow more time with --deadline.")
  if (["lost","unknown","cancelled"].includes(job.state) && !job.problem?.includes("before retrying")) notes.push("Check for file changes and other effects before retrying.")
  if (receipt?.fallback) notes.push("Fell back from "+receipt.fallback.from+" · "+receipt.fallback.why)
  const dropped = receipt?.undelivered
  if (dropped) notes.push("Output not delivered · stdout "+bytes(dropped.stdout)+" · stderr "+bytes(dropped.stderr))
  el("notice").hidden = !notes.length
  el("notice").replaceChildren(...notes.map(message => text("p", message)))
  el("clipped").hidden = !job.clipped
  el("raw").hidden = !request && !receipt
  const json = JSON.stringify({requested: request, receipt}, null, 2)
  if (el("json").textContent !== json) el("json").textContent = json
}

let revision = 0, complete = false
const logDecoder = new TextDecoder("utf-8", {fatal:true, ignoreBOM:true})
function logText(data) {
  try {
    return logDecoder.decode(data)
  } catch {
    const chunkSize = 32768
    let binary = ""
    for (let offset = 0; offset < data.length; offset += chunkSize) {
      binary += String.fromCharCode(...data.subarray(offset, offset+chunkSize))
    }
    return "Binary output (base64)\n"+btoa(binary)
  }
}
async function logs(job) {
  const current = ++revision
  const output = el("output")
  try {
    const reply = await request("logs/"+job.id)
    const data = new Uint8Array(await reply.arrayBuffer())
    if (current !== revision) return
    const content = data.length ? logText(data) : (active(job) ? "Waiting for output…" : "No output recorded.")
    if (content !== output.textContent) {
      const follow = output.scrollTop+output.clientHeight >= output.scrollHeight-2
      output.textContent = content
      if (follow) output.scrollTop = output.scrollHeight
    }
    el("log-error").textContent = ""
    complete = !active(job)
  } catch (error) {
    if (current !== revision) return
    if (output.textContent === "Loading output…") output.textContent = ""
    el("log-error").textContent = "Could not refresh logs. "+error.message
  }
}

function showJobs(data) {
  jobs = data
  lastJobs = Date.now()
  el("first-run").hidden = jobs.length > 0
  el("workspace").hidden = !jobs.length
  firstRun()
  list(true)
}
async function update(path, render, error) {
  try {
    const reply = await request(path)
    render(await reply.json())
    error.textContent = ""
    error.dataset.updated = clock(Date.now())
  } catch (e) {
    const stale = error.dataset.updated ? " Showing the snapshot from "+error.dataset.updated+"." : ""
    error.textContent = "Could not refresh "+path+". "+e.message+stale
  }
}
async function refresh() {
  if (el("refresh").disabled) return
  el("refresh").disabled = true
  el("time").textContent = "Refreshing…"
  await Promise.all([
    update("machines", showMachines, el("machine-error")),
    update("jobs", showJobs, el("job-error"))
  ])
  const failed = el("job-error").textContent || el("machine-error").textContent
  el("time").textContent = failed ? "Refresh incomplete" : "Updated "+clock(Date.now())
  el("refresh").disabled = false
}

function storage(data) {
  const {usage, policy, images} = data
  const disk = el("storage")
  const overview = text("div", "", "row")
  overview.append(text("b", bytes(data.total)+" in this home"),
    text("span", data.available == null ? "Disk space unknown" : bytes(data.available)+" free on disk"),
    text("small", "Measured "+clock(Date.now())))
  const items = text("div", "")
  for (const entry of usage.sort((a,b) => b.bytes-a.bytes)) {
    const row = text("div", "", "disk-row")
    row.append(text("span", entry.name, "id"), text("small", entry.owner), text("b", bytes(entry.bytes)))
    items.append(row)
  }
  const protectedImages = images.filter(image => image.pinned)
  const cache = count(images.length, "cached image")+" · "+protectedImages.length+" leased or shared · "+
    memory(policy.budgetMiB)+" cache budget · "+count(policy.days, "day")+" from build to expiry"
  const clean = text("p", "Preview eligible image cleanup with ")
  clean.append(text("code", "fabric clean --dry-run"), ". Environments and project files are excluded.")
  disk.replaceChildren(overview, text("p", data.home, "id muted"), items, text("p", cache), clean)
}
el("usage").onclick = async () => {
  el("usage").disabled = true
  el("usage").textContent = "Counting files…"
  await update("storage", storage, el("disk-error"))
  el("usage").textContent = "Calculate usage"
  el("usage").disabled = false
}
el("filter").oninput = el("state").onchange = () => {
  el("jobs").scrollTop = 0
  list()
}
el("reset").onclick = () => {
  el("state").value = "all"
  el("filter").value = ""
  el("filter").focus()
  list()
}
el("refresh").onclick = refresh
function autoRefresh() {
  if (el("auto").checked && !document.hidden) refresh()
}
el("auto").onchange = autoRefresh
document.addEventListener("visibilitychange", autoRefresh)
refresh()
setInterval(autoRefresh, 5000)
`;

export const dashboardPage = page+`<script>${dashboardScript}</script></body></html>`;
