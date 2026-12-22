export const dashboardClient = String.raw`
const el = id => document.getElementById(id)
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
const offering = m => m.state === "ready" && m.backends.length > 0
function firstRun() {
  const fleet = machines.some(offering)
  el("example").textContent = fleet ? "fabric run --preset fleet --no-project uname -sm" : "fabric run --no-project uname -sm"
  el("hint").textContent = "In another terminal, start a Linux guest "+(fleet ? "on a compatible provider" : "on this machine")+
    " without sharing project files. Its placement and output will appear here."
}
function metric(value, label, cls) {
  const item = text("span", value, cls)
  item.append(text("small", label))
  return item
}
function gauge(value, max, label, caption, cls) {
  const item = metric("", label, cls)
  item.prepend(text("span", caption))
  const bar = document.createElement("meter")
  bar.max = max
  bar.value = value
  bar.setAttribute("aria-label", label)
  item.append(bar)
  return item
}
function showMachines(data) {
  machines = data.machines
  // One entry a physical machine. Its first provider holds the offer the machine counts once.
  const byId = new Map(machines.map(m => [m.id, m]))
  const hosts = data.hosts.map(host => host.providers.map(id => byId.get(id)))
  const ready = hosts.map(([m]) => m).filter(offering)
  const total = key => ready.reduce((sum, m) => sum+m[key], 0)
  const free = total("freeSlots"), slots = total("slots")
  el("discovery").hidden = !machines.length || !data.message
  el("discovery").textContent = data.message || ""
  el("title").textContent = machines.length ? "Fleet overview" : "Connect a provider"
  el("summary").hidden = el("machine-list").hidden = el("add").hidden = !machines.length
  if (!machines.length) {
    el("guide").hidden = true
    el("add").setAttribute("aria-expanded","false")
  }
  el("ready").replaceChildren(String(ready.length), text("small", " of "+hosts.length+" ready"))
  el("cores").textContent = ready.length ? total("freeCores") : "Unknown"
  const [amount, unit] = memory(total("freeMemoryMiB")).split(" ")
  el("memory").replaceChildren(ready.length ? amount : "Unknown", text("small", ready.length ? " "+unit : ""))
  el("reserved").replaceChildren(ready.length ? String(slots-free) : "Unknown", text("small", ready.length ? " / "+slots : ""))
  el("message").textContent = data.message || "No machines connected. Check fabric service status or initialize a new fabric."
  el("setup").hidden = machines.length > 0
  el("scope").hidden = !ready.length
  firstRun()

  const grid = el("machines")
  const expanded = new Set(Array.from(grid.querySelectorAll("details[open]"), d => d.dataset.id))
  const focus = document.activeElement.closest("#machines details")?.dataset.id
  const copying = document.activeElement.matches("#machines button")
  grid.replaceChildren()
  for (const [m, ...others] of hosts) {
    const host = document.createElement("details")
    host.dataset.id = m.id
    host.open = expanded.has(m.id)
    const summary = document.createElement("summary")
    const content = text("div", "", "host-data stack")
    const online = m.state === "ready"
    const state = !online ? "Unreachable" : !offering(m) ? "Unavailable" : !m.freeSlots ? "Full" : "Ready"
    const status = text("span", state, "state "+(!online ? "bad" : state === "Ready" ? "ready" : "warn"))
    if (m.nativeAdmissionRefusal) status.append(text("small", "Native blocked", "warn"))
    summary.append(metric([m, ...others].map(x => x.name).join(" + "), online ? [m.platform === "darwin" ? "macOS" : m.platform, m.architecture].join(" · ") : "Provider"), status)
    const load = m.hostCpuPercent
    summary.append(load == null ? metric("—", "Host CPU unavailable", "load") : gauge(load, 100, "Host CPU", load+"%", "load"))
    if (online) {
      if (offering(m)) {
        const reserved = m.slots-m.freeSlots
        summary.append(metric(m.freeCores, "max "+m.cores+" per guest", "cpus"),
          metric(memory(m.freeMemoryMiB), "max "+memory(m.maxGuestMemoryMiB)+" per guest", "memory"),
          gauge(reserved, m.slots, " slots reserved", reserved+" / "+m.slots, "slots"))
      } else {
        summary.append(text("span", m.unavailable[0]?.why || "No backends available", "reason"))
      }
      content.append(text("p", "Backends · "+(m.backends.join(", ") || "None")),
        text("p", "Per-guest limits · "+count(m.cores,"CPU")+" · "+memory(m.maxGuestMemoryMiB)+" memory"+(m.maxSeconds ? " · "+duration(m.maxSeconds*1000) : "")),
        text("p", "Trusted host workspaces · "+(m.workspaces.join(", ") || "None")))
      if (m.freeGuestBudgetMiB > m.freeMemoryMiB && offering(m)) {
        content.append(text("p", "Host memory headroom limits the offer. "+memory(m.freeGuestBudgetMiB)+" remains in the guest budget.", "note"))
      }
      if (m.nativeAdmissionRefusal) content.append(text("p", "Native jobs blocked · "+m.nativeAdmissionRefusal, "note"))
      for (const issue of m.unavailable) {
        content.append(text("p", [issue.kind+" unavailable", issue.why, issue.fix].filter(Boolean).join(" · "), "note"))
      }
      const command = text("div", "", "command")
      const alias = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(m.name) && machines.filter(other => other.name === m.name).length === 1
      command.append(text("code", "fabric run --on "+(alias ? m.name : m.id)+" --no-project uname -sm"), text("button", "Copy"))
      if (offering(m)) content.append(command)
      content.append(text("p", "Offer sampled "+new Date(m.sampledAt).toLocaleString(), "muted"))
    } else {
      summary.append(text("span", [m.why, m.fix].filter(Boolean).join(" · "), "reason"))
    }
    content.append(text("p", m.id, "id muted"))
    for (const other of others) {
      content.append(text("p", "Same machine, counted once · also enrolled as "+other.name, "note"), text("p", other.id, "id muted"))
    }
    host.append(summary, content)
    grid.append(host)
    if (focus === m.id) (copying && content.querySelector("button") || summary).focus({preventScroll:true})
  }
  list()
  renderPeerActivity()
}

let peerRows = []
let peerEnabled = false
let peerVersion = 0
let peerController
function peerName(id) {
  return machines.find(machine => machine.id === id)?.name ?? id
}
function peerProviderNames(job) {
  return job.providers.map(peerName).join(", ") || (job.state === "starting" ? "Awaiting placement" : "Provider unavailable")
}
function peerStateLabel(state) {
  return state === "active" ? "Active" : state.charAt(0).toUpperCase()+state.slice(1)
}
function renderPeerActivity() {
  const panel = el("peer-activity")
  panel.replaceChildren()
  if (!peerEnabled) {
    panel.append(text("p", "Peer activity is off. Enable it to ask enrolled peers for current job summaries.", "muted"))
    return
  }
  if (!peerRows.length) panel.append(text("p", "No authorized peer activity shared right now.", "muted"))
  for (const row of peerRows) {
    const source = text("div", "", "peer-source")
    if (row.state === "unshared") {
      source.append(text("p", peerName(row.source)+" · Not sharing job summaries", "muted"))
    } else if (row.state === "unavailable") {
      source.append(text("p", peerName(row.source)+" · "+row.why, "note"))
    } else {
      const active = row.activity.history === "present" ? row.activity.active : 0
      source.append(text("h3", peerName(row.source)+" · "+count(active, "active job")))
      if (row.activity.history === "absent") {
        source.append(text("p", "No job history recorded", "muted"))
      } else {
        for (const job of row.activity.jobs) {
          const line = text("div", "", "peer-job")
          line.append(text("code", job.id.slice(0, 8)),
            text("span", peerProviderNames(job), "muted"),
            text("span", peerStateLabel(job.state), "state live"),
            text("small", duration(job.ageMs)))
          source.append(line)
        }
        if (row.activity.active > row.activity.jobs.length) {
          source.append(text("p", "Showing the newest "+row.activity.jobs.length, "muted"))
        }
      }
    }
    panel.append(source)
  }
}
async function refreshPeerActivity() {
  if (!peerEnabled) return
  const version = ++peerVersion
  peerController?.abort()
  const controller = new AbortController()
  peerController = controller
  try {
    const reply = await request("activity", { signal: controller.signal })
    const rows = await reply.json()
    if (version !== peerVersion || !peerEnabled) return
    peerRows = Array.isArray(rows) ? rows : []
    renderPeerActivity()
    el("peer-error").textContent = ""
  } catch (error) {
    if (error?.name === "AbortError") return
    if (version !== peerVersion || !peerEnabled) return
    peerRows = []
    if (error?.status === 401) {
      peerEnabled = false
      el("peer-enabled").checked = false
    }
    renderPeerActivity()
    el("peer-error").textContent = "Could not refresh peer activity. "+error.message
  }
}

const active = job => job.finished == null
const issue = job => !active(job) && job.state !== "succeeded"
const elapsed = job => duration((job.finished ?? lastJobs)-job.started)
const placement = job => machines.find(m => m.id === job.placement)?.name ?? job.placement
function modeLabel(job) {
  const mode = job.mode ?? job.receipt?.kind
  if (mode === "process") return "Workspace"
  if (!mode && job.receipt?.byProvider) return "Environment"
  return mode ? mode.charAt(0).toUpperCase()+mode.slice(1) : ""
}
function participation(job) {
  if (job.distribution) return job.distribution.usedProviders+" of "+job.distribution.providers+" machines ran processes"
  if (job.mode === "span" && job.resources?.length && job.resources.every(r => r.processes != null)) {
    return job.resources.filter(r => r.processes > 0).length+" of "+job.resources.length+" machines ran processes"
  }
  return ""
}
function jobLabel(job) {
  if (job.state === "queued" && !active(job)) return "Queue expired"
  return job.state.charAt(0).toUpperCase()+job.state.slice(1)
}
function jobClass(job) {
  if (active(job)) return job.state === "queued" ? "state warn" : "state live"
  return issue(job) ? "state bad" : "state"
}
function requested(job) {
  const r = job.requested
  return [r?.cpus && count(r.cpus,"CPU"), r?.memoryMiB && memory(r.memoryMiB)].filter(Boolean).join(" · ")
}
function list(refreshLogs=false) {
  const filter = el("filter").value.trim().toLowerCase()
  const state = el("state").value
  const visible = jobs.filter(job => {
    if (state === "active" && !active(job) || state === "issues" && !issue(job) || state === "succeeded" && job.state !== state) return false
    return [job.id,job.program,modeLabel(job),job.mode === "span" ? "distributed" : "",job.state,jobLabel(job),job.placement,placement(job),job.problem].join(" ").toLowerCase().includes(filter)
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
    const subtitle = [modeLabel(j), requested(j)].filter(Boolean).join(" · ")
    const where = j.mode && j.placement === j.mode && !j.receipt ? (active(j) ? "Awaiting placement" : "No placement recorded") : placement(j)
    item.append(metric(j.program, subtitle || j.id.slice(0,12)), metric(where, elapsed(j), "where"),
      text("span", jobLabel(j), jobClass(j)))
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
  el("outcome").className = jobClass(job)
  el("outcome").textContent = jobLabel(job)+(job.exitCode == null ? "" : " · Exit "+job.exitCode)
  el("problem").hidden = !job.problem
  el("problem").textContent = job.problem ?? ""

  const facts = el("facts")
  facts.replaceChildren()
  const fact = (label, value) => facts.append(text("dt", label), text("dd", value))
  const receipt = job.receipt
  const target = !receipt && (["starting","refused","queued","failed","unknown"].includes(job.state) || job.placement === job.mode)
  if (job.state === "admitted") fact("Progress", "The provider accepted the job. Waiting for the guest to boot.")
  if (job.state === "finishing") fact("Progress", "The guest exited. Fabric is cleaning up the project.")
  if (job.mode === "fleet" && receipt?.job) fact("Provider job", receipt.job)
  if (job.state === "cancelling") fact("Progress", "Cancellation requested. Waiting for the job to stop.")
  const mode = modeLabel(job)
  if (mode) fact("Mode", mode === "Span" ? "Span · "+(job.vitest ? "test shards" : "distributed execution") : mode)
  if (!target || job.placement !== job.mode) fact(target ? "Target" : "Placement", [placement(job),receipt?.backend?.kind].filter(Boolean).join(" · "))
  const work = participation(job)
  if (work) fact("Participation", work)
  fact("Reason", job.reason)
  if (job.network) fact("Network", job.network)
  const request = job.requested
  const size = requested(job)
  if (size) fact(job.mode === "span" ? "Requested per guest" : "Requested", size)
  const observed = receipt?.placement
  if (observed && !job.resources?.length) fact("Guest saw", count(observed.onlineCpus,"vCPU")+" · "+memory(observed.memoryMiB))
  const notes = []
  for (const host of job.resources ?? []) {
    const values = [host.backend !== receipt?.backend?.kind && host.backend, host.cpus && count(host.cpus,"vCPU"), host.memoryMiB && memory(host.memoryMiB),
      host.processes != null && count(host.processes,"process","processes"), host.cpuMs != null && duration(host.cpuMs)+" CPU time"]
    if (host.maxRssKiB != null) values.push(bytes(host.maxRssKiB*1024)+" peak RSS")
    if (!receipt?.timings && host.execMs != null) values.push(duration(host.execMs)+" execution")
    fact(receipt?.kind === "guest" ? "Guest saw" : host.provider, values.filter(Boolean).join(" · "))
  }
  if (receipt?.timings) {
    const t = receipt.timings
    fact("Timings", "Queue "+duration(t.queuedMs)+" · Boot "+duration(t.bootMs)+" · Run "+duration(t.execMs)+" · Stop "+duration(t.stopMs))
  }
  if (receipt?.kind === "guest" && receipt.filesystem) {
    fact("Filesystem", "Read "+bytes(receipt.filesystem.readBytes)+" · Write "+bytes(receipt.filesystem.writeBytes))
  }
  if (job.highlights?.length) fact("Explanation", job.highlights.join("\n"))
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
    const data = await readLog(job.id)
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
  jobs = data.sort((a,b) => Number(active(b))-Number(active(a)))
  const running = jobs.filter(active).length
  el("activity").hidden = !running
  el("activity").textContent = count(running, "active job")
  lastJobs = Date.now()
  el("first-run").hidden = jobs.length > 0
  el("workspace").hidden = !jobs.length
  firstRun()
  list(true)
}

function showStorage(data) {
  const {usage, policy, images, incomplete, unreadablePaths, reclaimable, protectedBytes} = data
  const overview = text("div", "", "row")
  overview.append(text("b", bytes(data.total)+(incomplete ? " counted in this home" : " in this home")),
    text("span", data.available == null ? "Disk space unknown" : bytes(data.available)+" free on disk"),
    text("small", "Measured "+clock(Date.now())))

  const content = []
  if (incomplete) {
    const warning = text("div", "", "note")
    warning.append(text("p", "Storage inventory incomplete. Usage may be undercounted. Cleanup figures use this partial inventory."))
    if (unreadablePaths?.length) {
      warning.append(text("p", "Unreadable paths"))
      const paths = text("ul", "", "disk-paths")
      for (const path of unreadablePaths) paths.append(text("li", path, "id"))
      warning.append(paths)
    }
    content.push(warning)
  }
  const items = text("div", "")
  for (const entry of usage.sort((a,b) => b.bytes-a.bytes)) {
    const row = text("div", "", "disk-row")
    row.append(text("span", entry.name, "id"),
      text("small", entry.owner+(entry.incomplete ? " · incomplete" : ""), entry.incomplete ? "warn" : ""),
      text("b", bytes(entry.bytes)+(entry.incomplete ? " counted" : "")))
    items.append(row)
  }
  content.push(overview, text("p", data.home, "id muted"), items)

  if (data.homes?.length) {
    const homes = text("div", "")
    for (const home of data.homes) {
      const row = text("div", "", "disk-row")
      row.append(text("span", home.path, "id"), text("small", (home.running ? "running" : "stopped")+" · last used "+new Date(home.used).toLocaleDateString()), text("b", bytes(home.bytes)))
      homes.append(row)
    }
    content.push(text("p", "Other Fabric homes on this machine"), homes)
  }

  const cleanup = text("div", "", "group")
  if (reclaimable != null) cleanup.append(text("span", bytes(reclaimable)+" reclaimable under the cache policy"))
  if (protectedBytes != null) cleanup.append(text("span", bytes(protectedBytes)+" protected from cache cleanup"))
  if (cleanup.hasChildNodes()) content.push(cleanup)

  const protectedImages = images.filter(image => image.pinned)
  const cache = count(images.length, "cached image")+" · "+protectedImages.length+" leased or shared · "+
    memory(policy.budgetMiB)+" cache budget · "+count(policy.days, "day")+" from build to expiry"
  const clean = text("p", "Preview eligible image cleanup with ")
  clean.append(text("code", "fabric clean --dry-run"), ". Environments and project files are excluded.")
  el("storage").replaceChildren(...content, text("p", cache), clean)
}

el("filter").oninput = el("state").onchange = () => {
  el("jobs").scrollTop = 0
  list()
}
el("activity").onclick = () => {
  el("filter").value = ""
  el("state").value = "active"
  el("state").onchange()
  el("jobs-heading").scrollIntoView()
  el("state").focus({preventScroll:true})
}
el("reset").onclick = () => {
  el("state").value = "all"
  el("filter").value = ""
  el("filter").focus()
  list()
}
el("peer-enabled").onchange = () => {
  peerEnabled = el("peer-enabled").checked
  peerVersion++
  peerController?.abort()
  peerController = undefined
  peerRows = []
  el("peer-error").textContent = ""
  renderPeerActivity()
  if (peerEnabled) refreshPeerActivity()
}
`;
