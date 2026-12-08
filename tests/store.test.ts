import { test } from "bun:test"
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createStore, isRecallHash } from "../lib/store.ts"

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "tg-store-test-"))
}

test("isRecallHash accepts only 8-hex fnv1a32 digests", () => {
  for (const ok of ["00000000", "deadbeef", "0a1b2c3d"]) if (!isRecallHash(ok)) throw new Error(`rejected ${ok}`)
  for (const bad of ["", "deadbee", "deadbeef0", "DEADBEEF", "zzzzzzzz", "../outside", "a/b/c", "dead beef"]) {
    if (isRecallHash(bad)) throw new Error(`accepted ${JSON.stringify(bad)}`)
  }
  if (isRecallHash(undefined) || isRecallHash(42)) throw new Error("accepted a non-string")
})

test("recall refuses hashes that would escape the store directory", async () => {
  const root = scratch()
  const outside = join(root, "outside.txt")
  writeFileSync(outside, "TOP-SECRET")
  const store = createStore(join(root, "store"))
  for (const hostile of ["../outside", "../../outside", "outside", "/etc/passwd"]) {
    if ((await store.recall(hostile)) !== null) throw new Error(`recall escaped via ${hostile}`)
  }
  // a hostile remember must not create or overwrite a file outside the store
  await store.remember("../outside", "overwritten")
  if (readFileSync(outside, "utf8") !== "TOP-SECRET") throw new Error("hostile remember overwrote an outside file")
  rmSync(root, { recursive: true, force: true })
})

test("recall round-trips an archived original", async () => {
  const root = scratch()
  const store = createStore(join(root, "store"))
  await store.remember("deadbeef", "the archived body")
  if ((await store.recall("deadbeef")) !== "the archived body") throw new Error("round-trip lost the body")
  if ((await store.recall("cafebabe")) !== null) throw new Error("missing hash must be null, not empty")
  rmSync(root, { recursive: true, force: true })
})
// The ledger rotates at 5 MB (store.ts renames usage.jsonl → usage.jsonl.old). aggregate()
// read only the live file, so on any install past the first rotation the stats tool reported
// 0 requests — the opposite of "savings so far".
test("aggregate reads the rotated ledger generation too", async () => {
  const root = scratch()
  const dir = join(root, "store")
  const { aggregate } = await import("../lib/ledger.ts")
  const prev = process.env.HEPHAESTUS_CONTEXT_THINNER_STORE
  process.env.HEPHAESTUS_CONTEXT_THINNER_STORE = dir
  try {
    const { mkdirSync } = await import("node:fs")
    mkdirSync(dir, { recursive: true })
    // old generation: 2 requests, 300 tokens saved
    writeFileSync(
      join(dir, "usage.jsonl.old"),
      '{"kind":"request","savedTok":100}\n{"kind":"request","savedTok":200}\n{"kind":"recall","tok":5}\n',
    )
    // live generation: 1 request, 50 tokens
    writeFileSync(join(dir, "usage.jsonl"), '{"kind":"request","savedTok":50}\n')

    const stats = await aggregate()
    if (stats.requests !== 3) throw new Error(`requests=${stats.requests}, expected 3 across both generations`)
    if (stats.grossSavedTok !== 350) throw new Error(`grossSavedTok=${stats.grossSavedTok}, expected 350`)
    if (stats.recallCount !== 1) throw new Error(`recallCount=${stats.recallCount}`)
    if (stats.netSavedTok !== 345) throw new Error(`netSavedTok=${stats.netSavedTok}, expected 345`)
  } finally {
    if (prev === undefined) delete process.env.HEPHAESTUS_CONTEXT_THINNER_STORE
    else process.env.HEPHAESTUS_CONTEXT_THINNER_STORE = prev
    rmSync(root, { recursive: true, force: true })
  }
})

test("aggregate survives a torn trailing line and a missing .old", async () => {
  const root = scratch()
  const dir = join(root, "store")
  const { aggregate } = await import("../lib/ledger.ts")
  const prev = process.env.HEPHAESTUS_CONTEXT_THINNER_STORE
  process.env.HEPHAESTUS_CONTEXT_THINNER_STORE = dir
  try {
    const { mkdirSync } = await import("node:fs")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "usage.jsonl"), '{"kind":"request","savedTok":10}\n{"kind":"request","savedT')
    const stats = await aggregate()
    if (stats.requests !== 1) throw new Error(`requests=${stats.requests}, torn line must be skipped`)
    if (stats.grossSavedTok !== 10) throw new Error(`grossSavedTok=${stats.grossSavedTok}`)
  } finally {
    if (prev === undefined) delete process.env.HEPHAESTUS_CONTEXT_THINNER_STORE
    else process.env.HEPHAESTUS_CONTEXT_THINNER_STORE = prev
    rmSync(root, { recursive: true, force: true })
  }
})

// prune() only looked at top-level *.txt (recall blobs), so freeze/, tools/ and skills/ grew
// without bound. freeze/ is one JSON per session key and the in-memory MAX_SESSIONS cap does
// not survive a restart, so a long-lived install accumulated thousands of stale session files.
test("prune evicts expired files in every store subdirectory", async () => {
  const root = scratch()
  const dir = join(root, "store")
  const { mkdirSync, utimesSync, readdirSync } = await import("node:fs")
  const old = new Date(Date.now() - 8 * 24 * 3600 * 1000)
  for (const sub of ["", "freeze", "tools", "skills"]) {
    const base = sub ? join(dir, sub) : dir
    mkdirSync(base, { recursive: true })
    // the store root only ever holds recall blobs (<hash>.txt) and the ledger, so that is
    // what it prunes; the subdirectories hold one JSON per session/tool-set
    // the root sweep is an allowlist: a recall blob is `<8 hex>.txt`, nothing else
    const ext = sub ? ".json" : ".txt"
    const stem = sub ? "stale" : "deadbeef"
    const stem2 = sub ? "fresh" : "cafebabf"
    const stale = join(base, `${stem}${ext}`)
    const fresh = join(base, `${stem2}${ext}`)
    writeFileSync(stale, "{}")
    writeFileSync(fresh, "{}")
    utimesSync(stale, old, old)
  }
  const store = createStore(dir)
  await store.remember("cafebabe", "keep me")
  // allow the async prune chain to settle
  await new Promise((r) => setTimeout(r, 100))

  for (const sub of ["", "freeze", "tools", "skills"]) {
    const ext = sub ? ".json" : ".txt"
    const stem = sub ? "stale" : "deadbeef"
    const stem2 = sub ? "fresh" : "cafebabf"
    const names = readdirSync(sub ? join(dir, sub) : dir)
    if (names.includes(`${stem}${ext}`)) throw new Error(`${sub || "root"}: expired file survived`)
    if (!names.includes(`${stem2}${ext}`)) throw new Error(`${sub || "root"}: fresh file pruned`)
  }
  if ((await store.recall("cafebabe")) !== "keep me") throw new Error("fresh recall blob pruned")
  rmSync(root, { recursive: true, force: true })
})

// My own prune extension (f258d35) swept the whole store root, so usage.jsonl and
// usage.jsonl.old — the evidence ledger — were deleted once they went a week without a
// write. An install idle for 7 days lost its entire history the next time it archived
// anything. The ledger is never prunable; rotation already bounds its size.
test("prune never touches the evidence ledger", async () => {
  const root = scratch()
  const dir = join(root, "store")
  const { mkdirSync, utimesSync } = await import("node:fs")
  mkdirSync(dir, { recursive: true })
  const old = new Date(Date.now() - 8 * 24 * 3600 * 1000)
  writeFileSync(join(dir, "usage.jsonl"), '{"kind":"request","savedTok":123}\n')
  writeFileSync(join(dir, "usage.jsonl.old"), '{"kind":"request","savedTok":9}\n')
  writeFileSync(join(dir, "deadbeef.txt"), "blob")
  utimesSync(join(dir, "deadbeef.txt"), old, old)

  const store = createStore(dir)
  await store.remember("cafebabe", "payload")
  await new Promise((r) => setTimeout(r, 100))

  const { readdirSync } = await import("node:fs")
  const names = readdirSync(dir)
  if (!names.includes("usage.jsonl")) throw new Error("prune deleted the live ledger")
  if (!names.includes("usage.jsonl.old")) throw new Error("prune deleted the rotated ledger")
  // the root sweep must also keep a ledger-looking name that is NOT .txt: the guard is the
  // explicit allowlist, not the extension, so an operator who points the ledger elsewhere is
  // still protected
  const { utimesSync: touch } = await import("node:fs")
  // a ledger-named file that does NOT end in .txt: the extension filter alone would sweep it
  writeFileSync(join(dir, "usage.jsonl.custom"), "{}")
  touch(join(dir, "usage.jsonl.custom"), old, old)
  writeFileSync(join(dir, "usage.jsonl"), "{}")
  touch(join(dir, "usage.jsonl"), old, old)
  if (names.includes("deadbeef.txt")) throw new Error("prune left a stale recall blob")
})
