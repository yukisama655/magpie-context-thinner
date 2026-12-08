// Recall store — Bun side only (fs). One file per truncated original, named by the
// FNV hash the marker carries. Capped and TTL-pruned best-effort; every failure is
// swallowed (fail-open: losing recall must never break a request).
import { join } from "node:path"
import { homedir } from "node:os"
import { mkdir, readFile, readdir, appendFile, writeFile, stat, lstat, rm, rename } from "node:fs/promises"
import type { LedgerRow } from "./types.ts"
import { signRow } from "./sign.ts"

const MAX_FILES = 200
const MAX_AGE_MS = 7 * 24 * 3600 * 1000 // TTL: one week
const LEDGER_ROTATE_BYTES = 5 * 1024 * 1024

// Every archived blob is keyed by fnv1a32, which always renders as exactly 8 hex chars.
// Anything else is not a key we produced: reject it before it reaches the filesystem, so a
// recall hash coming from a model or a hand-edited marker cannot address a path outside
// the store directory (`../outside`, absolute paths, NUL bytes). sqz leaves this to the MCP
// host; here the key space is closed, so the check is free and strictly safer.
const RECALL_HASH_RE = /^[0-9a-f]{8}$/
export function isRecallHash(hash: unknown): hash is string {
  return typeof hash === "string" && RECALL_HASH_RE.test(hash)
}

export function storeDir(): string {
  return process.env.HEPHAESTUS_CONTEXT_THINNER_STORE || join(homedir(), ".config", "magpie", "context-thinner-store")
}

// Recall store surface: archive originals by hash, read them back, append ledger rows.
export interface ContextThinnerStore {
  dir: string
  remember(hash: string, text: string): Promise<void>
  recall(hash: string): Promise<string | null>
  ledger(row: LedgerRow): Promise<void>
}

export function createStore(dir: string = storeDir()): ContextThinnerStore {
  let ready = mkdir(dir, { recursive: true }).catch(() => {})
  return {
    dir,
    async remember(hash: string, text: string) {
      // Same guard as recall: refuse anything that is not a 32-bit hex digest, so a
      // caller-supplied key can never address a file outside the store directory.
      if (!isRecallHash(hash)) return
      try {
        await ready
        await writeFile(join(dir, `${hash}.txt`), text)
        await prune(dir)
      } catch {}
    },
    async recall(hash: string) {
      if (!isRecallHash(hash)) return null
      try {
        return await readFile(join(dir, `${hash}.txt`), "utf8")
      } catch {
        return null
      }
    },
    async ledger(row: LedgerRow) {
      try {
        await ready
        // AGENTS rule 4: every claim written to the ledger is HMAC-signed, append-only.
        // Signing fails closed here — an unsigned row is never written, because a row that
        // cannot be verified is worse than no row.
        const signed = await signRow({ ...row } as Record<string, unknown>, dir)
        const p = join(dir, "usage.jsonl")
        await appendFile(p, JSON.stringify(signed) + "\n")
        const st = await stat(p).catch(() => null)
        if (st && st.size > LEDGER_ROTATE_BYTES) await rotateLedger(p)
      } catch {}
    },
  }
}

// Ledger rotation (audit B10, 2026-12-08): the old order deleted `.old` BEFORE renaming the live
// file, so a failed rename destroyed the archive it already had and left the live file growing
// past the cap. Order is now: move the live file aside first, and only replace the previous
// archive once that succeeded. If a step fails, nothing that existed is lost.
export async function rotateLedger(live: string): Promise<void> {
  const pending = live + ".next"
  try {
    await rm(pending, { force: true })
  } catch {}
  try {
    await rename(live, pending)
  } catch {
    return // the live file is untouched; leave the old generation alone
  }
  await rm(live + ".old", { force: true }).catch(() => {})
  // If this fails the pending file stays on disk: the evidence survives under a name the reader
  // ignores, which is strictly better than deleting it.
  await rename(pending, live + ".old").catch(() => {})
}

export const rotateLedgerForTest = rotateLedger

// Retention (2026-12-08, at the user's request: "xoá trong 3 ngày để nhẹ máy"). The ledger is
// append-only BETWEEN prunes — no row is ever rewritten — but whole rows older than the window are
// dropped, and a row that will not parse is dropped with them. Each remaining row keeps its own
// HMAC, so the history that survives is still verifiable. Returns how many rows went away.
export async function pruneLedger(dir: string, days: number, now = Date.now()): Promise<number> {
  const cutoff = now - Math.max(1, days) * 24 * 3600 * 1000
  const live = join(dir, "usage.jsonl")
  let raw = ""
  try {
    raw = await readFile(live, "utf8")
  } catch {
    return 0
  }
  const keep: string[] = []
  let dropped = 0
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line) as { t?: unknown }
      const t = typeof row?.t === "string" ? Date.parse(row.t) : NaN
      if (Number.isFinite(t) && t >= cutoff) keep.push(line)
      else dropped++
    } catch {
      dropped++ // a torn line from a crash mid-append cannot be evidence of anything
    }
  }
  if (dropped > 0) {
    // temp + rename: a reader either sees the old file or the pruned one, never a half file
    const temp = `${live}.${process.pid}.tmp`
    await writeFile(temp, keep.length ? keep.join("\n") + "\n" : "")
    await rename(temp, live)
  }
  // The rotated generation is pruned by its own mtime: once it is fully outside the window there is
  // nothing in it to keep.
  const old = join(dir, "usage.jsonl.old")
  try {
    const st = await stat(old)
    if (st.mtimeMs < cutoff) await rm(old, { force: true })
  } catch {}
  return dropped
}

// Prune every file the plugin writes under the store dir. The old version only looked at
// top-level *.txt (the recall blobs), so freeze/, tools/ and skills/ grew without bound:
// freeze alone is one JSON per session key, and the in-memory cap (MAX_SESSIONS) does not
// survive a restart, so a long-lived install accumulated thousands of stale session files.
//
// TTL applies everywhere; the count cap is per directory, so a busy recall store cannot
// evict the freeze entries of an active session.
const PRUNE_DIRS = ["", "freeze", "tools", "skills"]

// The ledger is the evidence record (AGENTS rule 3/4) — it is never pruned. Extending the
// sweep to the store root also caught usage.jsonl and usage.jsonl.old, so an install that
// went a week without a request lost its whole history the next time anything was archived.
// Rotation already bounds it: the live file is renamed at 5 MB and the previous .old is
// deleted, so at most two generations exist.
//
// The root is swept by ALLOWLIST, not by extension: a recall blob is exactly
// `<8 hex>.txt` (isRecallHash is the closed key space), and nothing else in the root is
// ours to delete. A new file dropped in the store dir is left alone rather than guessed at.
const isRecallBlob = (name: string): boolean => name.endsWith(".txt") && isRecallHash(name.slice(0, -4))

async function prune(dir: string): Promise<void> {
  const cutoff = Date.now() - MAX_AGE_MS
  for (const sub of PRUNE_DIRS) {
    const base = sub ? join(dir, sub) : dir
    let names: string[]
    try {
      // Never sweep through a link (audit B7): a junction placed at freeze/ or tools/ makes
      // readdir list files outside the store and rm delete them. The store owns real dirs only.
      const lst = await lstat(base)
      if (lst.isSymbolicLink() || !lst.isDirectory()) continue
      names = await readdir(base)
    } catch {
      continue // directory not created yet
    }
    const files: Array<{ p: string; m: number }> = []
    for (const n of names) {
      // the store root also holds the ledger — only the recall blobs are prunable there
      if (!sub && !isRecallBlob(n)) continue
      const p = join(base, n)
      // lstat, not stat: a link must not be mistaken for the file it points at.
      const st = await lstat(p).catch(() => null)
      if (!st || st.isSymbolicLink() || !st.isFile()) continue
      if (st.mtimeMs < cutoff) {
        await rm(p).catch(() => {})
        continue
      }
      files.push({ p, m: st.mtimeMs })
    }
    if (files.length <= MAX_FILES) continue
    files.sort((a, b) => a.m - b.m)
    for (const f of files.slice(0, files.length - MAX_FILES)) await rm(f.p).catch(() => {})
  }
}
