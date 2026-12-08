// Ledger reading + aggregation for the stats tool. Kept apart from index.ts so the logic is
// testable without the @opencode-ai/plugin import: a clean clone has no node_modules, and
// `bun test` failed on two cases purely because store.test.ts imported index.ts for this.
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { storeDir } from "./store.ts"
import { resolveSecret, verifyRow } from "./sign.ts"

export interface LedgerTotals {
  requests: number
  requestsWithSavings: number
  grossSavedTok: number
  recallCount: number
  expansionTok: number
  netSavedTok: number
  signedRows: number
  badSignatures: number
  note: string
}

// The ledger rotates at 5 MB (store.ts): the live file is renamed to usage.jsonl.old and a
// fresh one starts. Reading only usage.jsonl therefore reported 0 requests on any install
// past the first rotation — the exact opposite of "savings so far". Both generations are read;
// .old is the older half and is read first so the totals stay chronological.
export async function readLedger(): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = []
  for (const name of ["usage.jsonl.old", "usage.jsonl"]) {
    let raw = ""
    try {
      raw = await readFile(join(storeDir(), name), "utf8")
    } catch {
      continue
    }
    for (const line of raw.split("\n")) {
      if (!line) continue
      try {
        const row = JSON.parse(line)
        if (row && typeof row === "object") out.push(row as Record<string, unknown>)
      } catch {
        // a torn trailing line from a crash mid-append is not worth failing the whole report
      }
    }
  }
  return out
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0)

export async function aggregate(): Promise<LedgerTotals> {
  const rows = await readLedger()
  // Every row written by this plugin is signed (AGENTS rule 4). Verify as we read so the
  // stats tool can say whether the history is intact instead of silently reporting numbers
  // that may have been edited. A row with no signature counts as bad — an unsigned claim is
  // exactly what the rule forbids.
  const secret = await resolveSecret()
  let signedRows = 0
  let badSignatures = 0
  for (const r of rows) {
    if (verifyRow(r, secret)) signedRows++
    else badSignatures++
  }
  const req = rows.filter((r) => r.kind === "request")
  const rec = rows.filter((r) => r.kind === "recall")
  const grossSavedTok = req.reduce((a, r) => a + num(r.savedTok), 0)
  const expansionTok = rec.reduce((a, r) => a + num(r.tok), 0)
  return {
    requests: req.length,
    requestsWithSavings: req.filter((r) => num(r.savedTok) > 0).length,
    grossSavedTok,
    recallCount: rec.length,
    expansionTok,
    netSavedTok: grossSavedTok - expansionTok,
    signedRows,
    badSignatures,
    note: "tok = bytes/4 estimate; cache effects not priced here — join with magpie usage.jsonl for billed truth",
  }
}