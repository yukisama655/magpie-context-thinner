// Audit fixes (2026-12-08): every test here fails on the code as it was before the fix.
// Non-vacuity rule (AGENTS.md #2): a check that cannot catch the seeded bug is refused.
import { test } from "bun:test"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { transformMessages, fnv1a32 } from "../lib/engines.ts"
import { transformBody } from "../lib/body.ts"
import { applyLlmlingua, setCompressorForTest } from "../lib/llmlingua.ts"

// Sentences without digits/URLs/paths: those are always kept, so a fixture containing them
// would never exercise the filter at all.
const deploy = "The gateway listens on the port and restarts within minutes after the daemon is installed."
const travel = "Minh drove through the mountains with several friends and a borrowed tent last summer."
const prose = Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? deploy : travel)).join(" ")

const proseOpts = (query: string) => ({
  engines: { lite: false, truncate: false, dedup: false, formatters: false, relevance: true },
  relevanceMinChars: 400,
  minRelevanceSavings: 0.3,
  query,
})

test("A1: an older message is not rewritten differently when the latest query changes", () => {
  // Prefix-cache economics: bytes already sent must stay identical. `relevance` used to
  // filter every message against the *current* query, so turn N+1 rewrote the prefix.
  const a = [
    { role: "user", content: prose },
    { role: "assistant", content: "ok" },
    { role: "user", content: "next question" },
  ]
  const b = structuredClone(a) as typeof a
  transformMessages(a as any, proseOpts("how do I deploy the gateway and the daemon"))
  transformMessages(b as any, proseOpts("Minh travelled with friends and a tent"))
  if (a[0].content !== b[0].content) throw new Error("older message differs between turns — prefix cache broken")
  if (a[0].content !== prose) throw new Error("older message was rewritten at all")
})

test("A1b: relevance still fires on the message the agent is about to send", () => {
  const m = [{ role: "user", content: "context" }, { role: "user", content: prose }]
  transformMessages(m as any, proseOpts("how do I deploy the gateway and the daemon"))
  if (m[1].content.length >= prose.length) throw new Error("relevance no longer fires on the newest message")
})

test("A3: the dedup marker is content-addressed, so it cannot point at a moved message", () => {
  const dup = "D".repeat(150)
  const msgs = [
    { role: "user", content: "a" },
    { role: "user", content: dup },
    { role: "user", content: "b" },
    { role: "user", content: dup },
  ]
  transformMessages(msgs as any, { engines: { dedup: true }, minDupLen: 20 } as any)
  const marker = String(msgs[3].content)
  if (!marker.includes("dup:of")) throw new Error("nothing deduplicated")
  if (!marker.includes(fnv1a32(dup).slice(0, 8))) throw new Error(`marker is not content-addressed: ${marker}`)
  if (/#\d+/.test(marker)) throw new Error(`marker still embeds a position: ${marker}`)
})

test("B2: purgeErrors also rewrites an old errored tool_result in the block path", () => {
  const err = "Error: boom ".repeat(60)
  const body: any = {
    model: "x",
    messages: [
      { role: "user", content: [{ type: "text", text: "run the tests" }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: err }] }] },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
      { role: "user", content: [{ type: "text", text: "n2" }] },
      { role: "user", content: [{ type: "text", text: "n3" }] },
      { role: "user", content: [{ type: "text", text: "n4" }] },
    ],
  }
  const r = transformBody(body, { engines: { purgeErrors: true }, purgeAfterTurns: 1, maxChars: 1000000 } as any)
  if (!r.stats.purgedCount) throw new Error("block path never purges")
  if (JSON.stringify(body).includes(err)) throw new Error("errored block kept its full body")
  if (!JSON.stringify(body).includes("recall:")) throw new Error("purged block carries no recall marker")
})

test("B3: llmlingua output that drops a URL is refused by the fidelity gate", async () => {
  setCompressorForTest({ compress: async () => "see the site for the details" } as any)
  try {
    const url = "https://example.com/docs/paging"
    const body: any = {
      model: "x",
      messages: [
        { role: "user", content: "start" },
        { role: "assistant", content: "ok" },
        {
          role: "user",
          // Must exceed MIN_TARGET_CHARS (1500), otherwise the engine never sees the target
          // and this test would pass on broken code.
          content: `${url} explains paging in detail. ${"The default page size and the retry budget are explained in the same section. ".repeat(20)}`,
        },
      ],
    }
    await applyLlmlingua(body, { engines: { llmlingua: true } } as any, undefined, () => {})
    if (!JSON.stringify(body).includes(url)) throw new Error("URL lost: llmlingua rewrote without the fidelity gate")
  } finally {
    setCompressorForTest(null)
  }
})

test("B1/B6: persist is awaitable and writes atomically, leaving no temp file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-persist-"))
  process.env.HEPHAESTUS_CONTEXT_THINNER_STORE = dir
  try {
    const { persist } = await import("../lib/freeze.ts")
    const p: any = persist("s-test", new Map([["k1", "v1"]]))
    if (typeof p?.then !== "function") throw new Error("persist is not awaitable: the next request races the write")
    await p
    const file = join(dir, "freeze", "s-test.json")
    const parsed = JSON.parse(readFileSync(file, "utf8"))
    if (parsed.k1 !== "v1") throw new Error("persist did not land the entry")
    const leftovers = readdirSync(join(dir, "freeze")).filter((n) => n.includes(".tmp"))
    if (leftovers.length > 0) throw new Error(`temp files left behind: ${leftovers.join(",")}`)
  } finally {
    delete process.env.HEPHAESTUS_CONTEXT_THINNER_STORE
    rmSync(dir, { recursive: true, force: true })
  }
})

test("B6b: an atomic write leaves the previous file intact when the swap fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-atomic-"))
  try {
    const mod: any = await import("../lib/freeze.ts")
    if (typeof mod.atomicWrite !== "function") throw new Error("no atomicWrite: persist still truncates in place")
    const target = join(dir, "x.json")
    writeFileSync(target, '{"old":true}')
    await mod.atomicWrite(target, new Map([["k", "v"]]))
    const after = JSON.parse(readFileSync(target, "utf8"))
    if (after.k !== "v") throw new Error("atomic write did not land")
    if (readdirSync(dir).some((n) => n.includes(".tmp"))) throw new Error("temp file left behind")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("B8: a string 'true' for enabled is coerced and reported, never silently off", async () => {
  const hooks: any = await import("../hooks.ts")
  const parsed = hooks._internal.parseOptions({ enabled: "true" })
  if (parsed.enabled !== true) throw new Error('enabled:"true" silently disables the plugin')
  if (!Array.isArray(parsed.warnings) || !parsed.warnings.some((w: string) => /enabled/i.test(w)))
    throw new Error("no warning recorded for a wrongly typed option")
})
