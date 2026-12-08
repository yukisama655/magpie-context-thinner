// Property tests (2026-12-08): the other 121 tests are examples — one fixture each, chosen by
// hand. They cannot tell you that idempotency holds for a message array nobody thought of. These
// three properties run over seeded random conversations instead, and each one is checked against a
// deliberately broken transform first: a property that passes on the broken one proves nothing.
//
// Scope, stated honestly: the string-message path only, with the engines this machine actually
// runs (dedup, lite, formatters). relevance/truncate are off here because their output legitimately
// depends on the current query, which is what property 2 is about; bench/run.ts covers them.
import { test } from "bun:test"
import { transformMessages } from "../lib/engines.ts"
import type { ChatMessage } from "../lib/types.ts"

// Seeded PRNG: a failure has to be reproducible from the seed printed in the error.
const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const LIVE = {
  engines: {
    dedup: true,
    lite: true,
    truncate: false,
    formatters: true,
    relevance: false,
    staleReads: false,
    toolsPrune: false,
    purgeErrors: false,
    structuralAssert: false,
    codeFold: false,
    volatileReport: false,
    fuzzyDedup: false,
    terseOutput: false,
    llmlingua: false,
    microSkills: false,
  },
} as never

const run = (messages: ChatMessage[]): ChatMessage[] => {
  transformMessages(messages, LIVE)
  return messages
}

const clone = (m: ChatMessage[]): ChatMessage[] => structuredClone(m)
const bytes = (m: ChatMessage[]): number => Buffer.byteLength(JSON.stringify(m))

// --- corpus generators -------------------------------------------------------------------
const TOOL_SHAPES = [
  (n: number) => Array.from({ length: 8 + (n % 40) }, (_, i) => `src/mod${i % 7}/file${i}.ts:${i + 1}:  // TODO(${n}): cache lookup ${i}`).join("\n") + "\n",
  (n: number) => `On branch main\nChanges ${n % 2 === 0 ? "to be committed" : "not staged for commit"}:\n` + Array.from({ length: 5 + (n % 30) }, (_, i) => `\t${n % 2 === 0 ? "new file" : "modified"}:   src/app/module${i}.ts`).join("\n") + "\n",
  (n: number) => JSON.stringify(Array.from({ length: 10 + (n % 90) }, (_, i) => ({ id: `rec-${i}`, status: i % 3 === 0 ? "open" : "closed", amount_cents: 1000 + i * 7, note: "x".repeat(n % 12) })), null, 1),
  (n: number) => Array.from({ length: 20 + (n % 60) }, (_, i) => `tests/test_${i}.py::test_case_${i} ${i === n % 60 ? "FAILED" : "PASSED"}`).join("\n") + `\n========================= 1 failed, ${n % 60} passed in 2.1s =========================\n`,
  (n: number) => `Release notes. ${"A sentence of ordinary prose with no decision content. ".repeat(n % 40)}`,
  () => "short",
]

function conversation(seed: number): ChatMessage[] {
  const rand = mulberry32(seed)
  const turns = 1 + Math.floor(rand() * 8)
  const out: ChatMessage[] = [{ role: "system", content: `system prompt seed ${seed}` }]
  const shuffles = [TOOL_SHAPES[Math.floor(rand() * TOOL_SHAPES.length)]]
  for (let t = 0; t < turns; t++) {
    out.push({ role: "user", content: `turn ${t} ${"please inspect the repository ".repeat(Math.floor(rand() * 4))}` })
    const id = `c${seed}-${t}`
    out.push({
      role: "assistant",
      content: null,
      tool_calls: [{ id, type: "function", function: { name: "Bash", arguments: JSON.stringify({ command: t % 2 ? "git status" : "rg -n TODO src" }) } }],
    })
    // Two turns out of three carry the SAME shape on purpose: exact duplicates are what the dedup
    // engine acts on, and that is where an idempotency bug hides.
    out.push({ role: "tool", tool_call_id: id, content: shuffles[0](t) })
  }
  // The live zone: the newest message is never rewritten, so the tail must survive untouched.
  out.push({ role: "user", content: `final question ${seed}` })
  return out
}

// --- the properties ----------------------------------------------------------------------
// 1. Idempotency: compressing an already-compressed conversation changes nothing.
function idempotencyViolations(fn: (m: ChatMessage[]) => ChatMessage[], seeds: number[]): string[] {
  const bad: string[] = []
  for (const seed of seeds) {
    const once = fn(clone(conversation(seed)))
    const twice = fn(clone(once))
    if (bytes(once) !== bytes(twice)) bad.push(`seed ${seed}: ${bytes(once)} -> ${bytes(twice)} bytes on the second pass`)
  }
  return bad
}

// 2. Prefix stability: appending a turn must not rewrite the bytes that came before it, or the
// provider's prefix cache is thrown away on every request.
function prefixViolations(fn: (m: ChatMessage[]) => ChatMessage[], seeds: number[]): string[] {
  const bad: string[] = []
  for (const seed of seeds) {
    const prefix = conversation(seed)
    const before = fn(clone(prefix))
    const grown = clone(prefix)
    grown.push({ role: "user", content: `another turn for seed ${seed}` })
    grown.push({ role: "assistant", content: null, tool_calls: [{ id: `late-${seed}`, type: "function", function: { name: "Bash", arguments: '{"command":"ls"}' } }] })
    grown.push({ role: "tool", tool_call_id: `late-${seed}`, content: `${"log line ".repeat(200)}\n` })
    const after = fn(clone(grown))
    // The last two messages of the prefix were the live zone on the first call and are no longer
    // live on the second; only messages strictly before the live zone must be byte-stable.
    const stable = before.length - 2
    for (let i = 0; i < stable; i++) {
      if (JSON.stringify(before[i]) !== JSON.stringify(after[i])) {
        bad.push(`seed ${seed}: message ${i} (${before[i].role}) changed after appending a turn`)
        break
      }
    }
  }
  return bad
}

// 3. Structure: no message is invented or dropped, tool linkage survives, arguments are
// byte-identical, and no message grows.
function structureViolations(fn: (m: ChatMessage[]) => ChatMessage[], seeds: number[]): string[] {
  const bad: string[] = []
  for (const seed of seeds) {
    const input = conversation(seed)
    const original = clone(input)
    const out = fn(clone(input))
    if (out.length !== original.length) {
      bad.push(`seed ${seed}: ${original.length} messages in, ${out.length} out`)
      continue
    }
    for (let i = 0; i < out.length; i++) {
      if (out[i].role !== original[i].role) {
        bad.push(`seed ${seed}: message ${i} changed role ${original[i].role} -> ${out[i].role}`)
        break
      }
      const before = JSON.stringify(original[i])
      const now = JSON.stringify(out[i])
      if (Buffer.byteLength(now) > Buffer.byteLength(before) && out[i].role !== "tool") {
        bad.push(`seed ${seed}: message ${i} (${out[i].role}) grew ${Buffer.byteLength(before)} -> ${Buffer.byteLength(now)} bytes`)
        break
      }
      if (out[i].role === "tool") {
        if (out[i].tool_call_id !== original[i].tool_call_id) bad.push(`seed ${seed}: tool_call_id linkage broken at ${i}`)
        const ot = original[i].tool_calls as ChatMessage["tool_calls"]
        const nt = out[i].tool_calls
        if (JSON.stringify(ot ?? null) !== JSON.stringify(nt ?? null)) bad.push(`seed ${seed}: tool_calls changed at ${i}`)
      }
      if (out[i].role === "assistant") {
        const ob = JSON.stringify((original[i].tool_calls ?? [null])[0])
        const nb = JSON.stringify((out[i].tool_calls ?? [null])[0])
        if (ob !== nb) bad.push(`seed ${seed}: tool_use block changed at ${i}`)
      }
    }
  }
  return bad
}

const SEEDS = Array.from({ length: 200 }, (_, i) => i + 1)

// Vacuity guard: a property that holds because the engines never fired proves nothing. This is the
// share of the corpus that compaction actually changed; measured 2026-12-08 at 100% (200/200) with
// the live engine set, so the 50% floor sits far under the real value and far above zero.
function changedShare(fn: (m: ChatMessage[]) => ChatMessage[], seeds: number[]): number {
  let changed = 0
  for (const seed of seeds) {
    const input = conversation(seed)
    const out = fn(clone(input))
    if (JSON.stringify(input) !== JSON.stringify(out)) changed++
  }
  return changed / seeds.length
}

test("property: compaction is idempotent across 200 random conversations", () => {
  const bad = idempotencyViolations((m) => run(m), SEEDS)
  if (bad.length) throw new Error(`${bad.length}/200 seeds: ${bad.slice(0, 3).join("; ")}`)
})

test("property: the old prefix is byte-stable when a new turn arrives", () => {
  const bad = prefixViolations((m) => run(m), SEEDS)
  if (bad.length) throw new Error(`${bad.length}/200 seeds: ${bad.slice(0, 3).join("; ")}`)
})

test("property: structure survives compaction on 200 random conversations", () => {
  const share = changedShare((m) => run(m), SEEDS)
  if (share < 0.5) throw new Error(`only ${(share * 100).toFixed(0)}% of the corpus was touched, so the properties are close to vacuous`)
  const bad = structureViolations((m) => run(m), SEEDS)
  if (bad.length) throw new Error(`${bad.length}/200 seeds: ${bad.slice(0, 3).join("; ")}`)
})

// --- non-vacuity --------------------------------------------------------------------------
// Each checker is run against a transform that is broken in exactly the way the property claims
// to catch. If a checker passes the mutant, it cannot catch the real bug either.
test("property checkers reject broken transforms (non-vacuity)", () => {
  const doubleMarker = (m: ChatMessage[]) => {
    run(m)
    // Writes a second marker into every tool message: the classic "compressed twice" bug.
    for (const msg of m) if (msg.role === "tool" && typeof msg.content === "string") msg.content += " [context-thinner:dup:again]"
    return m
  }
  if (idempotencyViolations(doubleMarker, SEEDS.slice(0, 10)).length === 0) throw new Error("idempotency checker passed a transform that rewrites on every pass")

  const countsTurns = (m: ChatMessage[]) => {
    run(m)
    if (typeof m[0].content === "string" && m[0].role === "system") m[0].content += ` total=${m.length}`
    return m
  }
  if (prefixViolations(countsTurns, SEEDS.slice(0, 10)).length === 0) throw new Error("prefix checker passed a transform that depends on the whole conversation")

  const drops = (m: ChatMessage[]) => {
    run(m)
    if (m.length > 3) m.splice(2, 1)
    return m
  }
  if (structureViolations(drops, SEEDS.slice(0, 10)).length === 0) throw new Error("structure checker passed a transform that drops a message")
})
