// freeze: size cap, eviction order, disk round-trip, TTL reset.
//
// The store dir is redirected per test via HEPHAESTUS_CONTEXT_THINNER_STORE, which storeDir()
// reads on every call — unlike hooks.ts's module-scope createStore, freeze.ts resolves the
// path lazily, so the redirect takes effect here.
import { test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { getFrozen, getFrozenAsync, record, persist } from "../lib/freeze.ts"

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "tg-freeze-test-"))
  process.env.HEPHAESTUS_CONTEXT_THINNER_STORE = join(root, "store")
  return root
}

function cleanup(root: string): void {
  delete process.env.HEPHAESTUS_CONTEXT_THINNER_STORE
  rmSync(root, { recursive: true, force: true })
}

// persist() is fire-and-forget (mkdir → writeFile, errors swallowed), so it returns before the
// write lands. Poll for the real condition instead of guessing a duration.
async function waitForFile(path: string): Promise<string> {
  const deadline = Date.now() + 2000
  for (;;) {
    try {
      return readFileSync(path, "utf8")
    } catch {
      if (Date.now() > deadline) throw new Error(`file never appeared: ${path}`)
      await new Promise((r) => setTimeout(r, 10))
    }
  }
}

test("record: an oversized entry is skipped, a boundary entry is kept", () => {
  const root = scratch()
  try {
    const map = getFrozen("s1")
    record("s1", map, "aaaaaaaa", "x".repeat(4001))
    if (map.has("aaaaaaaa")) throw new Error("oversized entry stored")
    record("s1", map, "bbbbbbbb", "x".repeat(4000))
    if (map.get("bbbbbbbb")?.length !== 4000) throw new Error("boundary entry rejected")
  } finally {
    cleanup(root)
  }
})

test("record: the cap evicts the oldest entries, not the newest", () => {
  const root = scratch()
  try {
    const map = getFrozen("s2")
    for (let i = 0; i < 125; i++) record("s2", map, i.toString(16).padStart(8, "0"), `body-${i}`)
    if (map.size > 120) throw new Error(`size ${map.size} over cap 120`)
    if (map.has("00000000")) throw new Error("oldest entry survived eviction")
    if (!map.has("0000007c")) throw new Error("newest entry evicted")
  } finally {
    cleanup(root)
  }
})

test("record: an existing key is never overwritten", () => {
  const root = scratch()
  try {
    const map = getFrozen("s3")
    record("s3", map, "dddddddd", "first")
    record("s3", map, "dddddddd", "second")
    if (map.get("dddddddd") !== "first") throw new Error("existing entry overwritten")
  } finally {
    cleanup(root)
  }
})

test("getFrozenAsync: a map idle past the TTL is cleared", async () => {
  const root = scratch()
  try {
    const map = getFrozen("s4")
    record("s4", map, "eeeeeeee", "body")
    if (map.size !== 1) throw new Error("entry not recorded")
    // last seen an hour ago against a 1 ms TTL: the provider cache is long cold, so the
    // entries can never be substituted profitably and must not be kept
    map._lastSeen = Date.now() - 3600_000
    const reloaded = await getFrozenAsync("s4", 1)
    if (reloaded.size !== 0) throw new Error(`TTL did not clear the map (size ${reloaded.size})`)
  } finally {
    cleanup(root)
  }
})

test("getFrozenAsync: a session written by a previous process is loaded from disk", async () => {
  const root = scratch()
  try {
    // write the file the way persist() would, for a key this process has never seen
    const dir = join(root, "store", "freeze")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "s6.json"), JSON.stringify({ ffffffff: "persisted body" }))

    const map = await getFrozenAsync("s6", 60_000)
    if (map.get("ffffffff") !== "persisted body") throw new Error(`disk entry not loaded: ${JSON.stringify([...map])}`)
  } finally {
    cleanup(root)
  }
})

test("persist: writes a parseable snapshot to freeze/<key>.json", async () => {
  const root = scratch()
  try {
    const map = getFrozen("s5")
    record("s5", map, "12345678", "persisted body")
    persist("s5", map)
    const raw = JSON.parse(await waitForFile(join(root, "store", "freeze", "s5.json")))
    if (raw["12345678"] !== "persisted body") throw new Error(`disk content wrong: ${JSON.stringify(raw)}`)
  } finally {
    cleanup(root)
  }
})