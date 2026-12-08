import { test } from "bun:test"
import { relevanceFilter, makeShingles, jaccard, makeFuzzyIndex, fuzzyMatchOrRegister } from "../lib/semantic.ts"
import { transformMessages } from "../lib/engines.ts"
import { _internal as hooksInternal } from "../hooks.ts"

const filler = "The team met and discussed the general approach for the upcoming quarter in broad terms. "
const salient = "The migration deadline moved to November 14 and the retry budget is 3 attempts. "
const preserved = "Build failed with Error: ECONNREFUSED at /var/log/app/deploy.log. "

test("relevanceFilter: keeps salient + preserved sentences, drops generic filler", () => {
  const text = (filler.repeat(30) + salient + preserved + filler.repeat(30)).slice(0, 6000)
  const r = relevanceFilter(text, "when is the migration deadline and what is the retry budget?", {})
  if (!r) throw new Error("expected relevance output")
  if (!r.text.includes("November 14")) throw new Error("salient sentence dropped")
  if (!r.text.includes("ECONNREFUSED")) throw new Error("preserved sentence dropped")
  if (r.dropped < 20) throw new Error(`dropped only ${r.dropped}`)
})

test("relevanceFilter: gates — small text, few sentences, low savings", () => {
  if (relevanceFilter("short text", "query", {}) !== null) throw new Error("small text must skip")
  if (relevanceFilter(filler.repeat(10), "query", { relevanceMinChars: 1200 }) !== null)
    throw new Error("no-salient should still apply or gate on savings")
})

test("fuzzy: near-duplicate matches at ≥0.95, distinct content does not", () => {
  // realistic tool output: 120 unique lines, 2 lines differ on a rerun — word-shingle
  // jaccard stays ≈0.98 (repetitive short text amplifies diffs; long outputs do not)
  const line = (i: number) => `test suite run ${i}: module loaded, assertions passed, coverage 82.${i}% reported`
  const a = Array.from({ length: 120 }, (_, i) => line(i)).join("\n")
  const b = a.replace("coverage 82.50%", "coverage 82.51%").replace("run 7:", "run 7 (rerun):")
  const c = Array.from({ length: 120 }, (_, i) => `deploy step ${i}: pushing image layer, waiting for the rollout to finish completely`).join("\n")
  const idx = makeFuzzyIndex()
  if (fuzzyMatchOrRegister(idx, a, 1, 0.95) !== null) throw new Error("first registration must not match")
  if (fuzzyMatchOrRegister(idx, b, 2, 0.95) !== 1) throw new Error("near-duplicate must match #1")
  if (fuzzyMatchOrRegister(idx, c, 3, 0.95) !== null) throw new Error("distinct content must not match")
})

test("transformMessages: fuzzy dedup opt-in marks near-duplicates with recall archive", () => {
  const line = (i: number) => `test suite run ${i}: module loaded, assertions passed, coverage 82.${i}% reported`
  const a = Array.from({ length: 120 }, (_, i) => line(i)).join("\n")
  const b = a.replace("coverage 82.50%", "coverage 82.51%").replace("run 7:", "run 7 (rerun):")
  const remember = []
  const msgs = [
    { role: "user", content: "go" },
    { role: "tool", content: a },
    { role: "tool", content: b },
    { role: "user", content: "next" },
  ]
  const { messages, stats } = transformMessages(msgs, { fuzzyIndex: [], remember: (h, t) => remember.push([h, t]) })
  if (stats.fuzzyCount !== 1) throw new Error(`fuzzyCount=${stats.fuzzyCount}`)
  if (!/^\[context-thinner:dup~:of [0-9a-f]{8}\]$/.test(String(messages[2].content))) throw new Error(`marker: ${messages[2].content}`)
  if (remember.length !== 1) throw new Error("original not archived")
})

test("applyTerse: idempotent suffix on chat system and anthropic body.system", () => {
  const applyTerse =
    (hooksInternal.applyTerse as ((body: { messages?: unknown[]; system?: string }) => void) | undefined) ||
    ((hooksInternal.parseOptions as typeof hooksInternal.parseOptions | undefined) && null)
  if (typeof applyTerse !== "function") throw new Error("applyTerse not exported via _internal")
  const chat = { messages: [{ role: "system", content: "You are a coding agent." }, { role: "user", content: "hi" }] }
  applyTerse(chat)
  const once = chat.messages[0].content
  applyTerse(chat)
  if (chat.messages[0].content !== once) throw new Error("not idempotent")
  if (!once.includes("[context-thinner:tone]")) throw new Error("suffix missing")
  const anth = { system: "base", messages: [] }
  applyTerse(anth)
  applyTerse(anth)
  if (anth.system.split("[context-thinner:tone]").length !== 2) throw new Error("anthropic system not idempotent")
})

test("parseOptions: new engine flags default off except relevance", () => {
  const d = hooksInternal.parseOptions({})
  if (d.engines.relevance !== true) throw new Error("relevance should default on")
  for (const k of ["fuzzyDedup", "terseOutput", "llmlingua", "staleReads"] as const)
    if (d.engines[k] !== false) throw new Error(`${k} must default off`)
  if (d.relevanceMinChars !== 1200 || d.fuzzyThreshold !== 0.95) throw new Error("thresholds default wrong")
})

test("entropy-blob guard: real base64 protected, low-entropy runs not", async () => {
  const { classify, _internal } = await import("../lib/engines.ts")
  // real base64-ish: all 64 alphabet symbols present, high entropy
  const b64 = Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * 7919) % 251)).toString("base64")
  if (classify("payload " + b64).eligible) throw new Error("high-entropy base64 must be protected")
  if (_internal.shannonBitsPerChar("y".repeat(3000)) > 1) throw new Error("sanity: 'yyy' is low entropy")
  if (!classify("y".repeat(5000)).eligible) throw new Error("low-entropy run must stay eligible")
})

test("codeFold: python signatures kept, bodies folded with recall", async () => {
  const { formatCodeFold } = await import("../lib/codefold.ts")
  // build a big python file: 20 methods with 8-line bodies
  const body = []
  body.push("import os", "")
  for (let i = 0; i < 20; i++) {
    body.push(`    def method_${i}(self, x):`)
    for (let j = 0; j < 8; j++) body.push(`        total_${j} = x * ${j} + os.cpu_count()`)
    body.push(`        return total_7`)
  }
  const content = body.join("\n")
  const out = formatCodeFold(content)
  if (!out) throw new Error("expected folding on a 180+ line python file")
  for (const mustStay of ["import os", "def method_0(self, x):", "def method_19(self, x):"]) {
    if (!out.text.includes(mustStay)) throw new Error(`signature lost: ${mustStay}`)
  }
  if (out.text.includes("total_0 = x * 0")) throw new Error("body line survived")
  if (!out.text.includes("[context-thinner: code folded:")) throw new Error("marker missing")
})

test("codeFold: small files and prose bail out", async () => {
  const { formatCodeFold } = await import("../lib/codefold.ts")
  if (formatCodeFold("def a():\n    return 1\n".repeat(3)) !== null) throw new Error("small file folded")
  if (formatCodeFold("plain prose ".repeat(400)) !== null) throw new Error("prose folded")
})

test("freeze TTL: idle-expired session resets (provider cache is cold anyway)", async () => {
  const { getFrozenAsync } = await import("../lib/freeze.ts")
  process.env.HEPHAESTUS_CONTEXT_THINNER_STORE = "/tmp/hf-freeze-ttl-test"
  const m1 = await getFrozenAsync("ttl-test-key", 60000)
  m1.set("h1", "stored")
  // simulate idle beyond TTL by resetting the in-memory stamp
  m1._lastSeen = Date.now() - 120000
  const m2 = await getFrozenAsync("ttl-test-key", 60000)
  if (m2.size !== 0) throw new Error(`TTL reset failed: ${m2.size} entries`)
  delete process.env.HEPHAESTUS_CONTEXT_THINNER_STORE
})
