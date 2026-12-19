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

let machines = [], homes = [], jobs = [], selected = "", pinned = "", lastJobs
const fabric = item => homes.length > 1 && item.home != null ? homes[item.home]?.name || homes[item.home]?.home : ""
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
  homes = data.homes ?? []
  el("origin").textContent = homes.length > 1 ? "Submitted from "+homes.length+" Fabric homes" : "Submitted from this Fabric home"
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
  const stopped = machines.length ? homes.filter(home => home.message) : []
  el("homes").hidden = !stopped.length
  el("homes").replaceChildren(...stopped.map(home => text("p", home.home+" · "+home.message)))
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
    summary.append(metric(m.name, (available ? [m.platform, m.architecture, fabric(m)] : ["Provider", fabric(m)]).filter(Boolean).join(" · ")),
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
    return [job.id,job.program,job.mode,job.state,jobLabel(job),job.placement,placement(job),fabric(job),job.problem].join(" ").toLowerCase().includes(filter)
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
    item.append(metric(j.program, j.id.slice(0,12)), metric(placement(j), [fabric(j), elapsed(j)].filter(Boolean).join(" · "), "where"),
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
  if (fabric(job)) fact("Fabric", fabric(job)+" · "+homes[job.home].home)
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
  if (receipt?.kind === "guest" && receipt.filesystem) {
    fact("Filesystem", "Read "+bytes(receipt.filesystem.readBytes)+" · Write "+bytes(receipt.filesystem.writeBytes))
  }
  const notes = []
  for (const host of job.resources ?? []) {
    const values = [host.backend !== receipt?.backend?.kind && host.backend, host.cpus && count(host.cpus,"vCPU"), host.memoryMiB && memory(host.memoryMiB),
      host.processes != null && count(host.processes,"process","processes"), host.cpuMs != null && duration(host.cpuMs)+" CPU time"]
    if (host.maxRssKiB != null) values.push(bytes(host.maxRssKiB*1024)+" peak RSS")
    if (!receipt?.timings && host.execMs != null) values.push(duration(host.execMs)+" execution")
    fact(receipt?.kind === "guest" ? "Guest saw" : host.provider, values.filter(Boolean).join(" · "))
  }
  if (job.highlights?.length) fact("Explanation", job.highlights.join("\n"))
  else if (job.remoteProcesses != null) fact("Remote", count(job.remoteProcesses,"process","processes"))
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
  jobs = data
  lastJobs = Date.now()
  el("first-run").hidden = jobs.length > 0
  el("workspace").hidden = !jobs.length
  firstRun()
  list(true)
}

function showStorage(data) {
  el("storage").replaceChildren(...[data].flat().flatMap(homeStorage))
}
function homeStorage(data) {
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

  const cleanup = text("div", "", "group")
  if (reclaimable != null) cleanup.append(text("span", bytes(reclaimable)+" reclaimable under the cache policy"))
  if (protectedBytes != null) cleanup.append(text("span", bytes(protectedBytes)+" protected from cache cleanup"))
  if (cleanup.hasChildNodes()) content.push(cleanup)

  const protectedImages = images.filter(image => image.pinned)
  const cache = count(images.length, "cached image")+" · "+protectedImages.length+" leased or shared · "+
    memory(policy.budgetMiB)+" cache budget · "+count(policy.days, "day")+" from build to expiry"
  const clean = text("p", "Preview eligible image cleanup with ")
  clean.append(text("code", "fabric clean --dry-run"), ". Environments and project files are excluded.")
  return [...content, text("p", cache), clean]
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
`;
