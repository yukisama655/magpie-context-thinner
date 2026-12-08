// Live-zone freeze — headroom prefix_tracker, gateway adaptation.
// The client resends ORIGINAL tool output every turn (it never sees our transform), so
// freezing must be a Map: hash(role+originalContent) → the transformed text we already
// sent. On later turns we SUBSTITUTE the stored transformed bytes instead of recomputing
// — byte-identical to the provider's cached prefix, immune even to config changes.
// In-memory + best-effort persistence per session (ctx.session, else hash of first
// user message). Oversized entries skip storing; deterministic engines cover them.
import { dirname, join } from "node:path"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { fnv1a32 } from "./engines.js"
import { storeDir } from "./store.js"
import type { AgentBody, HookContext } from "./types.ts"

const MAX_SESSIONS = 50
const MAX_ENTRIES = 120
const MAX_STORED_CHARS = 4000 // beyond this, deterministic recompute is the fallback
// provider prompt caches expire (~5 min on Anthropic/OpenAI per headroom ttl_estimator):
// after TTL idle the cache is cold anyway, so freeze entries for that session are reset
const FREEZE_TTL_MS = 5 * 60 * 1000

// Freeze map for one session: origHash → transformed text, plus the bookkeeping
// fields stashed on the instance (last-seen stamp, pending disk-load promise).
interface FrozenMap extends Map<string, string> {
  _lastSeen?: number
  _loaded?: Promise<void>
}

const sessions = new Map<string, FrozenMap>() // key → Map<origHash, transformedText>

export function sessionKey(ctx: HookContext, body: AgentBody): string {
  const s = ctx && ctx.session ? String(ctx.session) : ""
  if (s) return "s" + s.slice(0, 80).replace(/[^\w.-]/g, "_")
  const first = Array.isArray(body?.messages) ? body.messages.find((m) => m && m.role === "user") : null
  const seed = first && typeof first.content === "string" ? first.content.slice(0, 500) : JSON.stringify(body?.messages || "").slice(0, 500)
  return "h" + fnv1a32(seed)
}

function filePath(key: string): string {
  return join(storeDir(), "freeze", `${key}.json`)
}

export function getFrozen(key: string): FrozenMap {
  let map = sessions.get(key)
  if (map) return map
  map = new Map<string, string>()
  sessions.set(key, map)
  if (sessions.size > MAX_SESSIONS) {
    const oldest = sessions.keys().next().value
    if (oldest !== undefined) sessions.delete(oldest)
  }
  // load promise is stored on the map so an awaiting caller never races the disk read
  map._lastSeen = Date.now()
  map._loaded = readFile(filePath(key), "utf8")
    .then((raw) => {
      const obj = JSON.parse(raw)
      if (obj && typeof obj === "object") for (const [k, v] of Object.entries(obj)) map.set(k, v as string)
    })
    .catch(() => {})
  return map
}

export async function getFrozenAsync(key: string, ttlMs = 5 * 60 * 1000): Promise<FrozenMap> {
  const map = getFrozen(key)
  await (map._loaded || Promise.resolve())
  // TTL check AFTER load: an idle-expired provider cache makes substitutions pointless
  if (map._lastSeen && Date.now() - map._lastSeen > ttlMs) {
    map.clear()
    map._lastSeen = Date.now()
  }
  map._lastSeen = Date.now()
  return map
}

export function record(key: string, frozenMap: Map<string, string>, hash: string, transformed: string): void {
  if (!hash || typeof transformed !== "string") return
  if (transformed.length > MAX_STORED_CHARS || frozenMap.has(hash)) return
  frozenMap.set(hash, transformed)
  if (frozenMap.size > MAX_ENTRIES) {
    const drop = frozenMap.size - MAX_ENTRIES
    let n = 0
    for (const k of frozenMap.keys()) {
      if (n++ >= drop) break
      frozenMap.delete(k)
    }
  }
}

// Atomic swap (audit B6, 2026-12-08): the old code truncated the live file in place, so a crash
// or a concurrent request left half-written JSON and lost the whole freeze map. Write a temp
// file beside it, then rename — atomic on the same volume.
export async function atomicWrite(file: string, value: Map<string, string> | string): Promise<void> {
  const text = typeof value === "string" ? value : JSON.stringify(Object.fromEntries(value))
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`
  await mkdir(dirname(file), { recursive: true })
  try {
    await writeFile(tmp, text)
    await rename(tmp, file)
  } catch (error) {
    try {
      await rm(tmp, { force: true })
    } catch {}
    throw error
  }
}

// Awaitable since the audit (B1): the caller used to fire-and-forget, so the next request could
// read the map before the write landed and lose the monotonic prefix the freeze exists to keep.
export function persist(key: string, frozenMap: Map<string, string>): Promise<void> {
  return atomicWrite(filePath(key), frozenMap).catch(() => {})
}
