// Mount, and keep the numbers moving without a refresh.
//
// A plugin page cannot fetch: the frame is sandboxed without allow-same-origin, so every URL is
// another origin's to it and XHR is refused before it starts. It can still add a <script>, and
// magpie fetches a page's own relative script through the window (which holds the cookie) and hands
// the bytes back as a data: address — _magpie/bridge.js, the __magpieInlined branch. So the next
// snapshot is pulled by adding a script element again, and the query is what stops an asset handler
// from answering with bytes it already had.
(() => {
const POLL_MS = 5000
const bridge = globalThis.magpie
const strings = () => globalThis.ContextThinnerStrings || {}

let timer = null
let inflight = false
let fails = 0
let seq = 0
// "bust" asks for stats.js?t=<ms>. A host that serves a page's files by exact path would turn that
// away, so one failure drops to the bare name for good — the window's asset read is a fresh read,
// not the browser's cache, so live data survives without the query.
let mode = "bust"

function paint() {
const view = globalThis.ContextThinnerView
if (view) view.render(globalThis.CONTEXT_THINNER_STATS, strings())
}

function showUpdate(state) {
const when = document.getElementById("updated")
const dot = document.getElementById("dot")
const t = strings()
const s = globalThis.CONTEXT_THINNER_STATS
if (!when) return
if (state === "ok" && s && s.at) {
when.textContent = (t.updated || "") + new Date(s.at).toLocaleTimeString("vi-VN")
if (dot) { dot.className = "dot live"; dot.title = t.live || "" }
} else if (state === "stale") {
when.textContent = t.stale || ""
if (dot) { dot.className = "dot stale"; dot.title = t.stale || "" }
}
}

function pull() {
if (inflight) return
inflight = true
seq += 1
const script = document.createElement("script")
script.src = mode === "bust" ? "stats.js?t=" + Date.now() + "&n=" + seq : "stats.js"
script.onload = () => {
inflight = false
fails = 0
script.remove()
paint()
showUpdate("ok")
}
script.onerror = () => {
inflight = false
script.remove()
if (mode === "bust") { mode = "plain"; pull(); return }
fails += 1
// One miss can be a publish caught mid-rename; two in a row is a page that cannot read its own
// snapshot, and the reader should be told rather than shown an old number as if it were new.
if (fails >= 2) showUpdate("stale")
}
document.head.appendChild(script)
}

function start() {
if (timer) return
timer = setInterval(pull, POLL_MS)
}
function stop() {
if (timer) { clearInterval(timer); timer = null }
}

function watchVisibility() {
if (bridge && typeof bridge.onVisibility === "function") {
// magpie lets go of a page left for ten minutes; polling a hidden one is pure waste.
bridge.onVisibility((visible) => (visible ? start() : stop()))
if (bridge.visible === false) return
} else if (typeof document.hidden === "boolean") {
document.addEventListener("visibilitychange", () => (document.hidden ? stop() : start()))
}
start()
}

globalThis.addEventListener("load", () => {
paint()
showUpdate("ok")
const tabs = document.getElementById("tabs")
if (tabs) {
tabs.addEventListener("click", (e) => {
const button = e.target && e.target.closest ? e.target.closest("button[data-metric]") : null
if (button && globalThis.ContextThinnerView) globalThis.ContextThinnerView.setMetric(button.dataset.metric)
})
}
watchVisibility()
})
})()
