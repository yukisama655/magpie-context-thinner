import { test } from "bun:test"
import { transformBody } from "../lib/body.ts"
import { buildToolIndex, staleReadsPass } from "../lib/toolindex.ts"
import { fnv1a32 } from "../lib/engines.ts"
import type { FuzzyIndexEntry, TextBlock, ToolResultBlock } from "../lib/types.ts"
import { makeShingles } from "../lib/semantic.ts"

const readTool = (id: string, path: string) => ({ id, type: "function", function: { name: "Read", arguments: JSON.stringify({ file_path: path }) } })
const writeTool = (id: string, path: string) => ({ id, type: "function", function: { name: "Write", arguments: JSON.stringify({ file_path: path }) } })

test("buildToolIndex classifies read/write ops across protocols", () => {
  const idx = buildToolIndex([
    { role: "assistant", tool_calls: [readTool("t1", "src/a.ts"), writeTool("t2", "src/b.ts")] },
    { role: "assistant", content: [{ type: "tool_use", id: "t3", name: "view", input: { path: "docs/x.md" } }] },
  ])
  if (idx.get("t1")!.op !== "read" || idx.get("t1")!.path !== "src/a.ts") throw new Error("chat read wrong")
  if (idx.get("t2")!.op !== "write") throw new Error("chat write wrong")
  if (idx.get("t3")!.op !== "read" || idx.get("t3")!.path !== "docs/x.md") throw new Error("anthropic tool_use wrong")
})

test("staleReadsPass: earlier read collapses, latest read and writes stay intact", () => {
  const fileA = "file A contents ".repeat(20)
  const fileB = "file B contents ".repeat(20)
  const msgs = [
    { role: "user", content: "look around" },
    { role: "assistant", content: null, tool_calls: [readTool("r1", "src/a.ts")] },
    { role: "tool", tool_call_id: "r1", content: fileA },
    { role: "assistant", content: null, tool_calls: [readTool("r2", "src/a.ts"), readTool("r3", "src/b.ts")] },
    { role: "tool", tool_call_id: "r2", content: "second view of A " + "y".repeat(220) },
    { role: "tool", tool_call_id: "r3", content: fileB },
    { role: "user", content: "now fix it" },
  ]
  const remember = []
  const n = staleReadsPass(msgs, buildToolIndex(msgs), (h, t) => remember.push([h, t]))
  if (n !== 1) throw new Error(`collapsed ${n}, want 1`)
  if (!String(msgs[2].content).startsWith("[context-thinner: stale read of src/a.ts")) throw new Error("stale read not stubbed")
  if (String(msgs[2].content).length >= fileA.length) throw new Error("no savings")
  if ((msgs[4].content as string).startsWith("[context-thinner: stale read")) throw new Error("latest read collapsed!")
  if (msgs[5].content !== fileB) throw new Error("unrelated read touched")
  if (remember.length !== 1) throw new Error("original not archived")
})

test("staleReadsPass: a later Write also supersedes an earlier read", () => {
  const msgs = [
    { role: "assistant", content: null, tool_calls: [readTool("r1", "cfg.yml")] },
    { role: "tool", tool_call_id: "r1", content: "old config " + "z".repeat(220) },
    { role: "assistant", content: null, tool_calls: [writeTool("w1", "cfg.yml")] },
    { role: "tool", tool_call_id: "w1", content: "written" },
    { role: "user", content: "done?" },
  ]
  const n = staleReadsPass(msgs, buildToolIndex(msgs), () => {})
  if (n !== 1) throw new Error(`write should supersede read, got ${n}`)
})

test("transformBody: anthropic text blocks and tool_result strings go through engines", () => {
  const long = "plain narrative sentence without numbers or paths. ".repeat(120)
  const body = {
    model: "x",
    system: "never touched system prompt",
    messages: [
      { role: "user", content: [{ type: "text", text: "hello" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "Read", input: { file_path: "n.md" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: long }] },
      { role: "user", content: [{ type: "text", text: "go on" }] },
    ],
  }
  const { stats, fresh } = transformBody(body, { maxChars: 500 })
  const tr = (body.messages[2].content as ToolResultBlock[])[0]
  if (stats.truncCount !== 1) throw new Error(`truncCount=${stats.truncCount}`)
  if (!(tr.content as string).includes("[context-thinner:recall:")) throw new Error("tool_result not truncated")
  if (body.system.includes("context-thinner")) throw new Error("system touched")
  // only the truncated tool_result changed, so only it is worth freezing — an identity
  // entry can never be substituted (the key is the hash of the ORIGINAL).
  if (fresh.length !== 1) throw new Error(`fresh=${fresh.length}, want 1 (the truncated block only)`)
})

test("transformBody: anthropic tool_result block-arrays go through engines per text block", () => {
  const body = {
    messages: [
      { role: "assistant", content: [{ type: "tool_use", id: "tu2", name: "Read", input: { file_path: "n2.md" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tu2", content: [{ type: "text", text: "a   b   c".repeat(60) }] }] },
    ],
  }
  transformBody(body, {})
  const inner = ((body.messages[1].content as ToolResultBlock[])[0].content as TextBlock[])[0]
  if (inner.text.includes("a   b")) throw new Error("lite did not run on inner block")
})

test("transformBody: freeze substitution reports restoredSavedTok (cache-tier accounting)", () => {
  const original = "w".repeat(4000)
  const stored = "[context-thinner:recall:feedbeef origChars=4000] short"
  const body = {
    messages: [
      { role: "assistant", tool_calls: [readTool("r9", "big.txt")] },
      { role: "tool", tool_call_id: "r9", content: original },
      { role: "user", content: "next" },
    ],
  }
  const frozenMap = new Map([[fnv1a32("tool\u0000" + original), stored]])
  const { stats } = transformBody(body, { frozenMap })
  if (stats.frozenCount !== 1) throw new Error(`frozenCount=${stats.frozenCount}`)
  if (stats.restoredSavedTok < 900) throw new Error(`restoredSavedTok=${stats.restoredSavedTok}`)
  if (body.messages[1].content !== stored) throw new Error("substitution missing")
})

test("transformBody: protectNewest keeps the live zone verbatim (block path)", () => {
  const long = "Sentence about deployment. " + "w ".repeat(400)
  const body = {
    messages: [
      { role: "user", content: [{ type: "text", text: long }] },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { role: "user", content: [{ type: "text", text: long }] },
    ],
  }
  const newestBefore = body.messages[2].content[0].text
  const { stats } = transformBody(body, { protectNewest: 1, maxChars: 300 })
  if (body.messages[2].content[0].text !== newestBefore) throw new Error("newest text block was rewritten")
  if (body.messages[0].content[0].text.length >= long.length) throw new Error("older message outside the live zone was not transformed")
  if (stats.truncCount !== 0) throw new Error(`newest counted as truncated: ${stats.truncCount}`)
})

test("transformBody: protectNewest suppresses dedup on the live zone (block path)", () => {
  const dup = "identical prose block " + "w ".repeat(300)
  const body = {
    messages: [
      { role: "user", content: [{ type: "text", text: dup }] },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { role: "user", content: [{ type: "text", text: dup }] },
    ],
  }
  const { stats } = transformBody(body, { protectNewest: 1, minDupLen: 120 })
  if (String(body.messages[2].content[0].text).includes("dup:of")) throw new Error("newest deduped despite protectNewest=1")
  if (stats.dedupCount !== 0) throw new Error(`dedup fired on the live zone: ${stats.dedupCount}`)
})

test("transformBody: uses the fuzzyIndex it is given (block path)", () => {
  const text = "the deployment pipeline validates every service configuration before shipping " + "release candidate to production and reports back ".repeat(3)
  const mk = () => ({
    messages: [
      { role: "user", content: [{ type: "text", text: "unrelated first message" }] },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { role: "user", content: [{ type: "text", text }] },
    ],
  })
  const second = (b: { messages: Array<{ content: Array<{ text: string }> }> }) => String(b.messages[2].content[0].text)

  const body = mk()
  const { stats } = transformBody(body as never, { fuzzyIndex: [{ sh: makeShingles(text), firstIdx: 0 }], minDupLen: 120 } as never)
  if (!second(body).includes("dup~:of")) throw new Error("seeded index entry not matched on the block path")
  if (stats.fuzzyCount !== 1) throw new Error(`fuzzyCount=${stats.fuzzyCount}`)

  const control = mk()
  transformBody(control as never, { minDupLen: 120 } as never)
  if (second(control).includes("dup~:of")) throw new Error("deduped without an index")
})

// The block path used to add every saving to liteBytes no matter which engine fired, so a dedup
// win was reported as prose-lightening and contradicted the per-engine counts in the same row.
test("transformBody: dedup savings land in dedupBytes, not liteBytes", () => {
  const dup = "the deployment pipeline validates every service configuration " + "x".repeat(200)
  const body = {
    model: "m",
    messages: [
      { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: dup }] },
      { role: "assistant", content: [{ type: "tool_use", id: "c2", name: "bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c2", content: dup }] },
    ],
  }
  const { stats } = transformBody(body as never, { protectNewest: 0 } as never)
  if (stats.dedupCount !== 1) throw new Error(`dedupCount=${stats.dedupCount}`)
  if (!(stats.dedupBytes > 0)) throw new Error(`dedupBytes=${stats.dedupBytes}`)
  if (stats.liteBytes !== 0) throw new Error(`liteBytes=${stats.liteBytes} — dedup win misattributed`)
})

// The block path wrote a recall marker but never called remember(), so the marker pointed at
// nothing and context-thinner_recall could not serve it. It also hashed the already-lite'd text,
// which would have archived a half-processed version.
test("transformBody: relevance on the block path archives the original for recall", () => {
  const filler = "The build number 4711 finished at 10:22:31 with exit code 0. ".repeat(20)
  const body = {
    model: "m",
    messages: [
      { role: "user", content: "check the build" },
      { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: filler + "That is all." }] },
    ],
  }
  const archived: Array<[string, string]> = []
  transformBody(body as never, { protectNewest: 0, minRelevanceSavings: 0, query: "unrelated zebras", remember: (h: string, t: string) => archived.push([h, t]) } as never)
  const block = (body.messages[2].content as Array<{ content: string }>)[0].content
  if (!block.includes("[context-thinner:recall:")) throw new Error("no recall marker")
  if (archived.length !== 1) throw new Error(`archived ${archived.length} entries, expected 1`)
  if (!block.includes(`origChars=${archived[0][1].length}`)) throw new Error("marker origChars does not describe the archived original")
})

// lastTouch was computed from tool_result messages only, so a Write issued in an assistant
// tool_calls block (OpenAI) or a tool_use block (Anthropic) did not count as touching the
// path until its result arrived — read→write on one path never collapsed, only read→read did.
test("staleReadsPass: a later write collapses an earlier read of the same path", () => {
  const read = (id: string, p: string) => ({ id, type: "function", function: { name: "Read", arguments: JSON.stringify({ file_path: p }) } })
  const write = (id: string, p: string) => ({ id, type: "function", function: { name: "Write", arguments: JSON.stringify({ file_path: p }) } })

  const openai = [
    { role: "assistant", content: null, tool_calls: [read("r1", "/a.py")] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "r1", content: "y".repeat(500) }] },
    { role: "assistant", content: null, tool_calls: [write("w1", "/a.py")] },
  ] as never[]
  const n = staleReadsPass(openai, buildToolIndex(openai))
  if (n !== 1) throw new Error(`openai read→write collapsed ${n}, expected 1`)
  if (!(openai[1] as { content: Array<{ content: string }> }).content[0].content.startsWith("[context-thinner: stale read"))
    throw new Error("openai read not stubbed")

  const anthropic = [
    { role: "assistant", content: [{ type: "tool_use", id: "r1", name: "Read", input: { file_path: "/b.py" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "r1", content: "z".repeat(500) }] },
    { role: "assistant", content: [{ type: "tool_use", id: "w1", name: "Edit", input: { file_path: "/b.py" } }] },
  ] as never[]
  if (staleReadsPass(anthropic, buildToolIndex(anthropic)) !== 1) throw new Error("anthropic read→write not collapsed")
})
