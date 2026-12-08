// Rendering, laid out the way magpie draws its own Insights / Usage / Requests page: a row of stat
// cells, the chart with its segmented switch, then plain tables. Every value is written with
// textContent or a style width, never innerHTML, so a number can never be read back as markup.
globalThis.ContextThinnerView = (() => {
const nf = new Intl.NumberFormat("en-US")

const num = (v) => (typeof v === "number" && isFinite(v) ? nf.format(v) : "–")
const tok = (v) => {
if (typeof v !== "number" || !isFinite(v)) return "–"
if (v >= 1e9) return nf.format(Math.round(v / 1e8) / 10) + "B"
if (v >= 1e6) return nf.format(Math.round(v / 1e5) / 10) + "M"
if (v >= 1e3) return nf.format(Math.round(v / 100) / 10) + "k"
return nf.format(v)
}
const el = (id) => document.getElementById(id)

let stats = null
let strings = {}
// Which series the chart draws. Kept here rather than in app.js so a repaint after a fresh publish
// keeps the reader's choice.
let metric = "pct"

const ENGINE_LABELS = [
["dedup", "dedup (repeats)", "dedupCount", "dedupBytes", "B"],
["formatters", "formatters (grep/git/test/json)", "fmtCount", "fmtBytes", "B"],
["lite", "lite (whitespace)", null, "liteBytes", "B"],
["truncate", "truncate (cut text)", "truncCount", "truncBytes", "B"],
["relevance", "relevance (per question)", "relevanceCount", "relevanceBytes", "B"],
["struct", "freeze (old bytes)", "frozenCount", null, null],
// The meter is the one row that costs instead of saving: it is priced in tokens and shown with a
// minus, so the table never implies the meter pays for itself.
["meter", "meter (one line per turn)", null, "meterTok", "tok"],
]

function div(cls, text) {
const d = document.createElement("div")
if (cls) d.className = cls
if (text != null) d.textContent = text
return d
}

function append(tbody, cells) {
const tr = document.createElement("tr")
for (const c of cells) tr.appendChild(c)
tbody.appendChild(tr)
}

function cell(value, cls) {
const td = document.createElement("td")
if (value && value.node) td.appendChild(value.node)
else td.textContent = value == null ? "" : String(value)
if (cls) td.className = cls
return td
}

function chip(on, label) {
const s = document.createElement("span")
s.className = "chip " + (on ? "chip-on" : "chip-off")
s.textContent = label
return s
}

function statCell(label, value, opts) {
const o = opts || {}
const c = div("cell")
c.appendChild(div("label", label))
c.appendChild(div("value" + (o.good ? " good" : ""), value))
if (typeof o.bar === "number") {
const track = div("track")
const fill = document.createElement("i")
fill.style.width = Math.max(0, Math.min(100, o.bar)) + "%"
track.appendChild(fill)
c.appendChild(track)
}
if (o.sub) c.appendChild(div("sub", o.sub))
if (o.title) c.title = o.title
return c
}

function paintCards() {
const t = strings
const total = stats.totals
const cfg = (stats.config && stats.config.engines) || {}
const onKeys = ENGINE_LABELS.filter(([key]) => key === "struct" || cfg[key] !== false).map(([key]) => key)

const box = el("cards")
box.textContent = ""
box.appendChild(statCell(t.saving, total.savedPct + "%", {
good: true,
bar: total.savedPct,
sub: tok(total.savedTok) + (t.tokUnit || "") + " · " + (t.p95 || "") + total.p95Pct + "%",
title: tok(total.savedTok) + " saved of " + tok(total.inTok),
}))
box.appendChild(statCell(t.token, tok(total.inTok), {
sub: t.out + tok(total.outTok) + " · " + tok(total.inTok - total.outTok) + (t.tokUnit || "") + (t.cutTok || ""),
}))
box.appendChild(statCell(t.request, num(total.requests), {
sub: total.requestsWithSavings + t.withSavings + " · " + t.p50 + total.p50Pct + "%",
}))
box.appendChild(statCell(t.engines, onKeys.length + "/" + ENGINE_LABELS.length, {
sub: onKeys.join(" · "),
title: onKeys.join(", "),
}))
}

function paintChart() {
const bars = el("bars")
const ticks = el("ticks")
bars.textContent = ""
ticks.textContent = ""
const rows = stats.recent || []
if (!rows.length) return

const values = rows.map((r) => (metric === "pct" ? Math.min(100, r.pct) : r.savedTok))
const max = Math.max(1, ...values)
// A label every so many bars, counted from the newest so the right-hand end is always labelled.
const every = Math.max(1, Math.ceil(rows.length / 7))
let lastLabel = ""

rows.forEach((r, i) => {
const v = values[i]
const bar = document.createElement("div")
bar.className = "b" + (v <= 0 ? " zero" : "")
bar.style.height = (v <= 0 ? 2 : Math.max(3, (v / max) * 100)) + "%"
bar.title = new Date(r.t).toLocaleTimeString("en-GB") + " · " + r.pct + "% · " + tok(r.savedTok) + (strings.tokUnit || "")
bars.appendChild(bar)

// Labelled from the newest end, and never twice with the same minute: fifteen requests can all
// land inside three minutes, and "21:25 21:25" beside each other says nothing.
const tick = document.createElement("span")
if ((rows.length - 1 - i) % every === 0) {
const label = new Date(r.t).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
if (label !== lastLabel) { tick.textContent = label; lastLabel = label }
}
ticks.appendChild(tick)
})
}

function paintEngines() {
const t = strings
const cfg = (stats.config && stats.config.engines) || {}
const e = stats.engines || {}
const body = el("engines")
body.textContent = ""
for (const [key, label, countKey, bytesKey, unit] of ENGINE_LABELS) {
// freeze is not a config flag: it is always on, so its row always reads "on".
const on = key === "struct" ? true : cfg[key] !== false
const picks = countKey ? e[countKey] || 0 : null
const bytes = bytesKey ? e[bytesKey] || 0 : null
const saved = bytes == null
? (key === "struct" ? tok(e.restoredSavedTok || 0) + (t.tokUnit || "") : "–")
: unit === "tok" ? "−" + tok(bytes) + (t.tokUnit || "") : num(bytes) + " B"
append(body, [
cell({ node: chip(on, on ? t.on : t.off) }),
cell(label),
cell(picks == null ? "–" : num(picks), "num"),
cell(saved, "num"),
])
}
}

function paintRecent() {
const t = strings
const body = el("recent")
body.textContent = ""
const rows = (stats.recent || []).slice().reverse()
for (const r of rows) {
const bar = document.createElement("div")
bar.className = "bar"
const fill = document.createElement("i")
fill.style.width = Math.max(0, Math.min(100, r.pct)) + "%"
bar.appendChild(fill)
bar.title = r.savedTok + " / " + r.inTok + " token"
const meter = document.createElement("div")
meter.className = "meter"
meter.appendChild(bar)
const pctLabel = document.createElement("span")
pctLabel.className = "pct"
pctLabel.textContent = r.pct > 100 ? ">100%" : r.pct + "%"
meter.appendChild(pctLabel)
append(body, [
cell(new Date(r.t).toLocaleTimeString("en-GB")),
cell(r.agent || "–"),
cell(tok(r.inTok), "num"),
cell(tok(r.outTok), "num"),
cell(tok(r.savedTok), "num"),
cell({ node: meter }),
])
}
}

function paint() {
paintCards()
paintChart()
paintEngines()
paintRecent()
el("note").textContent = strings.note || ""
el("engineNote").textContent = strings.engineNote || ""
}

function render(s, t) {
strings = t || {}
// An older magpie, or a plugin not yet handed its options, leaves config empty: every engine then
// reads "on", which is what the hook does with no options.
if (!s || !s.totals || !s.totals.requests) {
stats = null
el("body").hidden = true
el("empty").hidden = false
el("empty").textContent = strings.empty || strings.noStats || ""
el("window").textContent = strings.noStats || ""
return
}
stats = s
el("empty").hidden = true
el("body").hidden = false
el("window").textContent = strings.window ? strings.window(s.totals.requests) : ""
paint()
}

// The segmented switch under the chart's heading. Repaints only the chart.
function setMetric(m) {
if (m !== "pct" && m !== "tok") return
metric = m
for (const b of document.querySelectorAll("#tabs button")) b.setAttribute("aria-pressed", String(b.dataset.metric === m))
if (stats) paintChart()
}

return { render, setMetric, tok, num }
})()
