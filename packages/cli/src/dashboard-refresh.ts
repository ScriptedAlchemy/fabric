export const dashboardRefresh = String.raw`
const token = location.hash.slice(1)
async function request(path) {
  const reply = await fetch("/"+path, {method:"POST", headers:{Authorization:"Bearer "+token}})
  if (reply.status === 401) {
    el("auto").checked = false
    throw Error("Open the full private URL printed by fabric dashboard.")
  }
  if (!reply.ok) throw Error((await reply.json()).error || "Request failed ("+reply.status+").")
  return reply
}

async function readLog(id) {
  const reply = await request("logs/"+id)
  return new Uint8Array(await reply.arrayBuffer())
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

el("usage").onclick = async () => {
  const button = el("usage")
  const panel = el("storage")
  const error = el("disk-error")
  button.disabled = true
  button.textContent = "Counting files…"
  panel.setAttribute("aria-busy", "true")
  error.textContent = ""
  try {
    const reply = await request("storage")
    showStorage(await reply.json())
  } catch (e) {
    panel.replaceChildren()
    error.textContent = "Could not refresh storage. "+e.message
  } finally {
    panel.removeAttribute("aria-busy")
    button.textContent = "Calculate usage"
    button.disabled = false
  }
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
