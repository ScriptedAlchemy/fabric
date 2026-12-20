import { dashboardClient } from "./dashboard-client.ts";
import { dashboardRefresh } from "./dashboard-refresh.ts";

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
.bar { min-height: 52px; padding-block: 8px }
.brand { font-size: 18px; letter-spacing: -.5px; font-weight: 660 }
.brand svg { width: 26px; height: 26px; fill: var(--blue); stroke: none }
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
h1 { font-size: 22px; letter-spacing: -.5px; font-weight: 600 }
h2, #detail h3 { font-size: 17px; letter-spacing: -.3px; font-weight: 590 }
h3 { font-size: 15px }
small, dt, .muted, footer { color: var(--muted); font-size: 13px }
main > section { margin-top: 14px }
.stack > * + * { margin-top: 10px }
.panel { border: 1px solid var(--line); border-radius: 9px }
.pad { padding: 18px }
#summary { display: grid; grid-template-columns: repeat(4,1fr); padding-block: 9px; border-block: 1px solid var(--line) }
#summary div { padding-inline: 24px; border-left: 1px solid var(--line) }
#summary div:first-child { border: 0; padding-left: 0 }
#summary dt { display: flex; align-items: center; gap: 8px }
#summary dd { font-size: 24px; font-weight: 540; letter-spacing: -.6px; margin-top: 3px }
#summary small { font-size: 15px; letter-spacing: 0; font-weight: 450 }
.state { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 510; color: var(--muted) }
.state::before { content: ""; background: currentColor; border-radius: 50%; flex: none; width: 7px; height: 7px }
.ready::before { background: #6ed6af }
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
#machine-list { margin-top: 0 }
#columns, #machines summary {
  display: grid; align-items: center; grid-template-columns: 1.5fr 1fr 1.2fr .9fr 1.1fr 1fr 10px; gap: 14px;
  padding: 6px 15px; border-bottom: 1px solid var(--line); font-size: 13px;
}
#columns { color: var(--muted); font-size: 12px; background: var(--panel); padding-block: 8px }
#machines summary:hover, #machines details[open] summary { background: var(--hover) }
#machines summary::-webkit-details-marker { display: none }
#machines summary::after { content: ""; width: 6px; height: 6px; border: solid var(--muted); border-width: 0 1.5px 1.5px 0; transform: rotate(45deg) }
#machines details[open] summary::after { transform: rotate(225deg) }
#machines summary > :first-child { font-size: 14px; font-weight: 560 }
#machines summary small { display: block; font-size: 12px; font-weight: 400 }
#machines .state small { flex-basis: 100% }
#machines .reason { grid-column: 4 / 7; color: var(--muted) }
#machines .state { flex-wrap: wrap; gap: 4px 7px }
.host-data { padding: 14px 16px; background: var(--panel); border-bottom: 1px solid var(--line); font-size: 13px }
.host-data .id { user-select: all }
.load, .slots { display: flex; align-items: center; gap: 10px; white-space: nowrap }
.load meter::-webkit-meter-optimum-value { background: #74c5bc }
.load meter::-moz-meter-bar { background: #74c5bc }
meter { width: 47%; height: 12px; appearance: none; background: transparent }
meter::-webkit-meter-bar { border: 0; background: #363842; height: 5px }
meter::-moz-meter-bar { background: var(--blue) }
meter::-webkit-meter-optimum-value { background: var(--blue) }
#scope, #jobs-scope { font-size: 12px }
#activity { color: var(--accent) }
#peer-activity-panel { border-color: #3a3f55 }
#peer-activity-panel .peer-source + .peer-source { border-top: 1px solid var(--line); padding-top: 12px; margin-top: 12px }
.peer-job { display: grid; grid-template-columns: minmax(8ch, auto) 1fr auto auto; gap: 10px; align-items: center; padding: 7px 0 }
.peer-job code { color: var(--fg) }
.peer-job .state { white-space: nowrap }
.peer-opt-in { display: flex; align-items: center; gap: 10px; flex-wrap: wrap }
#add { background: transparent; color: var(--muted) }
#workspace { display: grid; grid-template-columns: 44% 56%; overflow: hidden }
#jobs { overflow: auto; overscroll-behavior: contain }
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
#facts dd { white-space: pre-line; overflow-wrap: anywhere }
pre {
  white-space: pre-wrap; tab-size: 4; background: #090a0e; color: #e2e4ee; border: 1px solid #24252b;
  border-radius: 6px; padding: 14px; max-height: 300px; overflow: auto; margin-top: 7px;
}
.log { min-height: 92px }
#raw summary { color: var(--accent); padding-block: 4px; font-size: 13px }
#raw pre { background: var(--panel) }
.disk-paths { margin: 4px 0 0; padding-inline-start: 20px; white-space: pre-wrap }
.disk-row { display: grid; grid-template-columns: 1fr 1fr auto; align-items: center; gap: 10px; padding: 9px 0; border-top: 1px solid var(--line) }
footer { padding: 22px 0 40px; font-size: 12px }
@media (min-width: 961px) {
  #workspace > div > .pad { padding: 12px 15px }
  .load span { min-width: 4ch }
  .slots span { min-width: 7ch }
  #workspace { height: clamp(400px, 72vh, 760px) }
  #workspace > div { display: flex; flex-direction: column; min-height: 0 }
  #detail { overflow: auto }
  #machines :is(.slots, .load) small {
    position: absolute; width: 1px; height: 1px; clip-path: inset(50%); overflow: hidden;
  }
}
@media (max-width: 960px) {
  #workspace { grid-template-columns: 1fr }
  #detail { border-left: 0; border-top: 1px solid var(--line) }
  #jobs { max-height: 45vh }
  #columns { display: none }
  #machines summary { grid-template-columns: 1.2fr 1fr 1fr 10px; gap: 6px 10px; padding: 10px 0 }
  #machines summary::after { grid-column: 4; grid-row: 1 }
  #machines .cpus { grid-column: 1 }
  #machines .reason { grid-column: 1 / -1 }
  #machines .slots, #machines .load { display: block; white-space: normal }
  #machines meter { display: none }
  #machines .cpus::after { content: " CPUs" }
  #machines :is(.cpus, .memory) small { display: none }
  #machines .load small, #machines .slots small { display: inline; margin-left: 4px }
  #machines .slots { grid-column: 3 }
  #machines .slots small { margin-left: 0 }
  #machine-list { margin-top: 8px }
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
  #machines summary { grid-template-columns: 1fr 1fr 1.2fr 8px; column-gap: 4px }
  #machines summary > :first-child { grid-column: span 2 }
  #machines .load { grid-column: 1 / -1; grid-row: 2 }
  #machines .cpus { grid-row: 3 }
  #machines .memory { grid-column: 2; grid-row: 3 }
  #machines .slots { grid-column: 3 / -1; grid-row: 3 }
  #machines .reason { grid-row: 3; grid-column: 1 / -1 }
  #machines .load { display: flex; gap: 0 }
  #machines .load meter { display: block; margin-left: 12px; flex: 1 }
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
  <div class="brand group">${icon("M1 7 12 1 23 7 12 13ZM1 10 12 16 23 10V14L12 20 1 14ZM1 17 8 21V24L1 20Z")}Fabric</div>
  <div class="controls group"><span id="time">Connecting…</span>
    <label><input id="auto" type="checkbox" checked>Auto · 5s</label>
    <button id="refresh">${icon("M20 11a8 8 0 1 0-2 6M20 4v7h-7")}Refresh</button>
  </div>
</div></header>
<main>
  <section class="stack" aria-labelledby="title">
    <div class="row"><h1 id="title">Fleet overview</h1>
      <div class="group"><button id="activity" hidden></button>
      <button id="add" aria-controls="guide" aria-expanded="false" hidden>${icon("M12 5v14M5 12h14")}Add machine</button></div>
    </div>
    <div id="guide" class="stack" hidden>
      <h3>Add a provider from your terminal</h3>
      <p>Run <code>fabric add HOST</code> on the seed. Replace HOST with a trusted SSH alias. Run <code>fabric status</code> to check the new provider.</p>
      <p class="muted">To find a nearby machine, run <code>fabric add --available</code> there and <code>fabric discover</code> on the seed. Verify its full ID before pairing.</p>
    </div>
    <div class="error" id="machine-error" role="alert"></div>
    <div id="discovery" class="note" role="status" hidden></div>
    <dl id="summary" hidden>
      <div><dt>${icon("M3 3h18v7H3zM3 14h18v7H3zM6 6.5h1M6 17.5h1")}Machines</dt><dd id="ready"></dd></div>
      <div><dt>${icon("M5 5h14v14H5zM9 9h6v6H9zM9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3")}CPUs offered</dt><dd id="cores"></dd></div>
      <div><dt>${icon("M2 5h20v12H2zM6 9v4M10 9v4M14 9v4M18 9v4M5 17v2M9 17v2M15 17v2M19 17v2")}Memory offered</dt><dd id="memory"></dd></div>
      <div><dt>${icon("M3 4h7v7H3zM14 4h7v7h-7zM3 15h7v6H3zM14 15h7v6h-7z")}Slots reserved</dt><dd id="reserved"></dd></div>
    </dl>
    <div id="machine-list" class="stack" hidden>
      <div>
        <div id="columns" aria-hidden="true"><span>Machine</span><span>State</span><span>Host CPU</span><span>CPUs offered</span><span>Memory offered</span><span>Slots reserved</span></div>
        <div id="machines"></div>
      </div>
      <p id="scope" class="muted">Each guest must fit one machine. Offers reflect scheduling limits and memory headroom. Host CPU covers all processes.</p>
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
    <section class="panel pad stack" id="peer-activity-panel" aria-labelledby="peer-activity-heading">
      <div class="row">
        <div><h2 id="peer-activity-heading">Other submitters</h2><small>Authorized live work from enrolled peers. Logs and paths stay on their homes.</small></div>
        <label class="peer-opt-in"><input id="peer-enabled" type="checkbox">Show peer jobs</label>
      </div>
      <div class="error" id="peer-error" role="alert"></div>
      <div id="peer-activity" class="stack" aria-live="polite"><p class="muted">Peer activity is off. Enable it to ask enrolled peers for current job summaries.</p></div>
    </section>
    <div class="row"><h2 id="jobs-heading">Jobs</h2><span class="muted" id="jobs-scope">Submitted from this Fabric home · Active jobs first</span></div>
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
            <label class="search">${icon("M18 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M16 16l5 5")}<input id="filter" type="search" placeholder="Find jobs by name, mode or machine" aria-label="Filter jobs by program, mode, machine, ID or state"></label>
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
    <div id="storage" class="stack" aria-live="polite"><p class="muted">Check space used by this Fabric home, including environments, history and cached images.</p></div>
  </section>
  <footer>Read-only · Keep this URL and job output private. Stop the dashboard with Ctrl+C in the terminal.</footer>
</main>`;

export const dashboardScript = dashboardClient + dashboardRefresh;
export const dashboardPage = page + `<script>${dashboardScript}</script></body></html>`;
