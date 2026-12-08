// The Magpie page for this plugin. A plugin page can read only two things: its own options, and
// files inside its own folder loaded with <script src>. So the hook publishes a snapshot of the
// ledger as `page/stats.js` — `globalThis.CONTEXT_THINNER_STATS = {...}` — through a temp file and a
// rename, so a page opening mid-write never parses half a document.
//
// Nothing here contains conversation text: rows carry counts and token estimates only, which is
// the whole reason a page can be published at all.
import { mkdir, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { readLedger } from "./ledger.ts"

// Retention the user asked for: keep three days, then forget. The ledger stays append-only between
// prunes; a prune drops whole rows, so every remaining row keeps its own HMAC and stays verifiable.
export const RETAIN_DAYS = 3
// The page re-reads its snapshot every 5 s, so the snapshot is written on the same beat: a longer
// publish interval would make the page look frozen between two writes while it is polling a file
// that has not changed yet ("tôi phải refresh liên tục").
const PUBLISH_EVERY_MS = 5_000
const PRUNE_EVERY_MS = 60 * 60 * 1000
// The user asked to see only the last 15 requests ("chỉ xem hiệu quả của 15 request gần nhất
// thôi"): the numbers on the page are that window, not the whole retained history. 3 days is how
// long the ledger is kept, 15 is how much the page shows.
export const RECENT_LIMIT = 15
// Percentiles ignore runs smaller than this: a probe request of 61 tokens that saves 60 reports
// 98% and would drag p50 up on fifteen samples. Ratios still count in the totals.
const MIN_PCT_TOK = 1000

let lastPublish = 0
let lastPrune = 0
// The page needs fifteen rows, not the whole ledger. Reading and parsing 3.000 rows every 15 s cost
// ~3 ms and ~9 MB of garbage per publish inside the app's hooks host (measured 2026-12-08:
// readLedger x10 = 39 ms, RSS 27 -> 52 MB), which is what "ăn ram" was. The hook now hands each
// finished row over and the page is published from this small buffer.
const BUFFER = RECENT_LIMIT + 15
let buffer: Array<Record<string, unknown>> = []
let seeded = false

export function recordRow(row: Record<string, unknown>): void {
  buffer.push(row)
  if (buffer.length > BUFFER) buffer = buffer.slice(-BUFFER)
}

// Test seam: the buffer is module state, and the point of the test is that it stays bounded.
export const bufferRows = (): Array<Record<string, unknown>> => buffer.slice()

// One ledger read per host lifetime, not per publish: the buffer starts with what the file already
// holds, then grows from recordRow.
async function seed(): Promise<void> {
  if (seeded) return
  seeded = true
  try {
    buffer = (await readLedger()).filter((r) => r && r.kind === "request").slice(-BUFFER)
  } catch {}
}

export const pageDir = (): string => fileURLToPath(new URL("../page/", import.meta.url))
export const statsFile = (): string => join(pageDir(), "stats.js")

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0)
const ms = (v: unknown): number => (typeof v === "string" ? Date.parse(v) : NaN)

export interface PageConfig {
  enabled?: boolean
  engines?: Record<string, unknown>
}

export interface PageStats {
  at: string
  retainDays: number
  limit: number
  config: PageConfig
  totals: {
    requests: number
    requestsWithSavings: number
    inTok: number
    outTok: number
    savedTok: number
    savedPct: number
    p50Pct: number
    p95Pct: number
    bestPct: number
  }
  engines: Record<string, number>
  recent: Array<Record<string, unknown>>
  note: string
}

export const pct = (saved: number, input: number): number => (input > 0 ? Math.round((saved / input) * 1000) / 10 : 0)

export function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0
  const i = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * q)))
  return sorted[i]
}

// Pure: rows in, stats out. The page test drives this directly with fixture rows, so the window and
// the percentile maths are covered without touching a real ledger.
export function buildStats(rows: Array<Record<string, unknown>>, nowMs: number, config: PageConfig = {}, limit = RECENT_LIMIT): PageStats {
  const cutoff = nowMs - RETAIN_DAYS * 24 * 60 * 60 * 1000
  const all = rows
    .filter((r) => r && r.kind === "request")
    .filter((r) => {
      const t = ms(r.t)
      return Number.isFinite(t) && t >= cutoff
    })
    .sort((a, b) => ms(a.t) - ms(b.t))
  const req = all.slice(-Math.max(1, limit))

  const inTok = req.reduce((a, r) => a + num(r.inTok), 0)
  const outTok = req.reduce((a, r) => a + num(r.outTok), 0)
  const savedTok = req.reduce((a, r) => a + num(r.savedTok), 0)
  const forPct = req.filter((r) => num(r.inTok) >= MIN_PCT_TOK)
  const percents = (forPct.length ? forPct : req).map((r) => pct(num(r.savedTok), num(r.inTok))).sort((a, b) => a - b)
  const sum = (...keys: string[]) => req.reduce((a, r) => a + keys.reduce((b, k) => b + num(r[k]), 0), 0)

  return {
    at: new Date(nowMs).toISOString(),
    retainDays: RETAIN_DAYS,
    limit: req.length,
    config,
    totals: {
      requests: req.length,
      requestsWithSavings: req.filter((r) => num(r.savedTok) > 0).length,
      inTok,
      outTok,
      savedTok,
      savedPct: pct(savedTok, inTok),
      p50Pct: quantile(percents, 0.5),
      p95Pct: quantile(percents, 0.95),
      bestPct: percents.length ? percents[percents.length - 1] : 0,
    },
    engines: {
      dedup: sum("dedupCount"),
      dedupBytes: sum("dedupBytes"),
      liteBytes: sum("liteBytes"),
      truncCount: sum("truncCount"),
      truncBytes: sum("truncBytes"),
      fmtCount: sum("fmtCount"),
      fmtBytes: sum("fmtBytes"),
      relevanceCount: sum("relevanceCount"),
      relevanceBytes: sum("relevanceBytes"),
      purgedCount: sum("purgedCount"),
      frozenCount: sum("frozenCount"),
      restoredSavedTok: sum("restoredSavedTok"),
      toolsPrunedTok: sum("toolsPrunedTok"),
      volatileMsgs: sum("volatileMsgs"),
      meterTok: sum("meterTok"),
    },
    recent: req.map((r) => ({
      t: r.t,
      agent: r.agent || "",
      model: r.model || "",
      inTok: num(r.inTok),
      outTok: num(r.outTok),
      savedTok: num(r.savedTok),
      pct: pct(num(r.savedTok), num(r.inTok)),
      dedup: num(r.dedupCount),
      fmt: num(r.fmtCount),
      frozen: num(r.frozenCount),
    })),
    note: "tok = bytes/4 estimate; cache effects are not priced here — the provider's cache_read figure is the billed truth",
  }
}

async function writeAtomic(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  await writeFile(temp, text, "utf8")
  await rename(temp, file)
}

// Publishes at most every 5 s from the in-memory buffer. Every failure is swallowed — a stats file
// must never break a request.
export async function publishStats(config: PageConfig = {}, now = Date.now()): Promise<boolean> {
  if (now - lastPublish < PUBLISH_EVERY_MS) return false
  lastPublish = now
  try {
    await seed()
    if (buffer.length === 0) return false
    const stats = buildStats(buffer, now, config)
    await writeAtomic(statsFile(), `globalThis.CONTEXT_THINNER_STATS = ${JSON.stringify(stats)}\n`)
    return true
  } catch {
    return false
  }
}

export function shouldPrune(now = Date.now()): boolean {
  return now - lastPrune >= PRUNE_EVERY_MS
}

export function markPruned(now = Date.now()): void {
  lastPrune = now
}

export const _internal = { writeAtomic, PUBLISH_EVERY_MS, PRUNE_EVERY_MS }
