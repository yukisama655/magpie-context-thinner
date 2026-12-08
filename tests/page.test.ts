// The Magpie page and the 3-day retention (2026-12-08, user request: watch effectiveness inside
// magpie, and do not keep a log around). The page itself is HTML; what can be wrong is the numbers
// it draws with and the pruning that decides what survives, so both are tested here.
import { test } from "bun:test"
import { mkdtemp, readFile, writeFile, stat, utimes } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildStats, bufferRows, pct, quantile, recordRow, RETAIN_DAYS } from "../lib/page.ts"
import { pruneLedger } from "../lib/store.ts"

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse("2026-12-08T12:00:00Z")
const at = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString()

const row = (daysAgo: number, inTok: number, savedTok: number, extra: Record<string, unknown> = {}) => ({
  kind: "request",
  t: at(daysAgo),
  agent: "dsh",
  model: "m",
  inTok,
  outTok: inTok - savedTok,
  savedTok,
  dedupCount: 0,
  fmtCount: 0,
  ...extra,
})

test("page stats: only the last 15 requests are counted", () => {
  // 20 requests, oldest 5 huge: if the window is ignored they dominate every figure.
  const rows: Array<Record<string, unknown>> = []
  for (let i = 0; i < 5; i++) rows.push(row(2 - i * 0.1, 1_000_000, 900_000))
  for (let i = 0; i < 15; i++) rows.push(row(1 - i * 0.01, 1000, 500))
  const s = buildStats(rows as never, NOW)
  if (s.limit !== 15) throw new Error(`window is ${s.limit} requests, want 15`)
  if (s.totals.requests !== 15) throw new Error(`counted ${s.totals.requests} requests, want 15`)
  if (s.totals.inTok !== 15_000) throw new Error(`old rows leaked into the window: ${s.totals.inTok} tokens in`)
  if (s.totals.savedPct !== 50) throw new Error(`savedPct ${s.totals.savedPct}`)
  // the retention constant is still reported, because that is how long the ledger itself is kept
  if (s.retainDays !== RETAIN_DAYS) throw new Error("retention constant not reported")
})

test("page stats: rows outside the 3-day retention are never counted, even inside the window", () => {
  const rows = [row(6, 1000, 500), row(5, 1000, 500), row(0.5, 1000, 400)]
  const s = buildStats(rows as never, NOW)
  if (s.totals.requests !== 1) throw new Error(`kept ${s.totals.requests}, want 1`)
})

test("page stats: percentiles come from per-request ratios, not from the total", () => {
  const rows = [row(2, 1000, 100), row(1, 1000, 500), row(0.5, 1000, 900), row(0.2, 1000, 300)]
  const s = buildStats(rows as never, NOW)
  // ratios: 10, 50, 90, 30 -> sorted 10,30,50,90; p50 index floor(4*0.5)=2 -> 50
  if (s.totals.p50Pct !== 50) throw new Error(`p50 ${s.totals.p50Pct}`)
  if (s.totals.p95Pct !== 90) throw new Error(`p95 ${s.totals.p95Pct}`)
  if (s.totals.bestPct !== 90) throw new Error(`best ${s.totals.bestPct}`)
  if (pct(1, 0) !== 0) throw new Error("division by zero must read as 0, not NaN")
  if (quantile([], 0.5) !== 0) throw new Error("empty quantile must read 0")
})

test("page stats: a tiny probe request does not drag the percentiles", () => {
  // 14 real turns at 4.5% plus one 61-token probe at 98%: p50 must stay near the real turns.
  const rows: Array<Record<string, unknown>> = []
  for (let i = 0; i < 14; i++) rows.push(row(1 - i * 0.01, 100_000, 4_500))
  rows.push(row(0.5, 61, 60))
  const s = buildStats(rows as never, NOW)
  if (s.totals.p50Pct > 10) throw new Error(`p50 ${s.totals.p50Pct}% is dragged by a 61-token probe`)
  // the probe still counts in the totals, because it is a real request
  if (s.totals.requests !== 15) throw new Error("probe was dropped from the totals")
})

test("page stats: engine counters are summed over the window, non-request rows ignored, recent capped", () => {
  const rows: Array<Record<string, unknown>> = [row(2, 1000, 100, { dedupCount: 2, dedupBytes: 400 }), { kind: "recall", t: at(1), hash: "x", tok: 50 }]
  for (let i = 0; i < 40; i++) rows.push(row(0.5, 1000, 10 + i, { fmtCount: 1, fmtBytes: 100 }))
  const s = buildStats(rows as never, NOW)
  // 41 request rows, the earliest one (the dedup row) falls outside a 15-request window
  if (s.totals.requests !== 15) throw new Error(`recall rows or the window leaked: ${s.totals.requests} requests`)
  if (s.engines.fmtCount !== 15 || s.engines.fmtBytes !== 1500) throw new Error(`formatter counters over the window are wrong: ${s.engines.fmtCount}`)
  if (s.engines.dedup !== 0) throw new Error("a row outside the 15-request window was summed")
  if (s.recent.length !== 15) throw new Error(`recent list is ${s.recent.length}, want 15`)
  // newest last, so the page can reverse for display
  const times = s.recent.map((r) => Date.parse(String(r.t)))
  for (let i = 1; i < times.length; i++) if (times[i] < times[i - 1]) throw new Error("recent list is not chronological")
})

test("page stats: a row without a parseable time is not counted", () => {
  const rows = [{ kind: "request", t: "not-a-date", inTok: 500, savedTok: 500 }, row(1, 100, 10)]
  const s = buildStats(rows as never, NOW)
  if (s.totals.requests !== 1) throw new Error("undated row was counted")
})

test("page buffer: bounded, newest kept, so publishing never re-reads the ledger", () => {
  // 40 rows in, buffer out. Before this buffer existed every publish parsed the whole ledger
  // (~3 ms and ~9 MB of garbage each time, inside the app's hooks host).
  for (let i = 0; i < 40; i++) recordRow(row(1 - i * 0.001, 1000, 10 * i, { mark: i }))
  const kept = bufferRows()
  if (kept.length > 31) throw new Error(`buffer grew to ${kept.length} rows`)
  if (kept[kept.length - 1].mark !== 39) throw new Error("newest row is not the last one kept")
  if (kept.some((r) => typeof r.mark !== "number")) throw new Error("a non-request row entered the buffer")
  // The page draws from the buffer, so the same numbers must come out of it.
  const s = buildStats(kept as never, NOW)
  if (s.totals.requests !== 15) throw new Error(`buffered stats show ${s.totals.requests} requests, want 15`)
})

test("retention: prune drops rows older than the window and keeps the rest readable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tg-prune-"))
  const live = join(dir, "usage.jsonl")
  const keepA = JSON.stringify(row(1, 1000, 100))
  const keepB = JSON.stringify(row(0.1, 1000, 900))
  const drop = JSON.stringify(row(6, 1000, 500))
  await writeFile(live, [drop, keepA, "{torn", keepB, ""].join("\n"))

  const dropped = await pruneLedger(dir, 3, NOW)
  if (dropped !== 2) throw new Error(`dropped ${dropped} rows, want 2 (old + torn)`)
  const lines = (await readFile(live, "utf8")).split("\n").filter(Boolean)
  if (lines.length !== 2) throw new Error(`kept ${lines.length} rows, want 2`)
  const parsed = lines.map((l) => JSON.parse(l))
  if (parsed.some((p) => p.t === undefined)) throw new Error("a kept row is not valid JSON")
  if (!parsed.every((p) => Date.parse(p.t) >= NOW - 3 * DAY)) throw new Error("an old row survived")
  // second run has nothing to do
  if ((await pruneLedger(dir, 3, NOW)) !== 0) throw new Error("prune is not idempotent")
})

test("retention: the rotated generation is removed once it is fully outside the window", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tg-prune-old-"))
  const live = join(dir, "usage.jsonl")
  const old = join(dir, "usage.jsonl.old")
  await writeFile(live, JSON.stringify(row(0.5, 100, 10)) + "\n")
  await writeFile(old, JSON.stringify(row(9, 100, 10)) + "\n")
  const stale = new Date(NOW - 9 * DAY)
  await utimes(old, stale, stale)
  await pruneLedger(dir, 3, NOW)
  let exists = true
  try {
    await stat(old)
  } catch {
    exists = false
  }
  if (exists) throw new Error("a 9-day-old rotated ledger was kept")
  // A fresh .old must survive: it may hold rows still inside the window.
  await writeFile(old, JSON.stringify(row(0.4, 100, 10)) + "\n")
  await pruneLedger(dir, 3, NOW)
  if ((await stat(old)).size === 0) throw new Error("a fresh rotated ledger was emptied")
})
