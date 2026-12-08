import { test } from "bun:test"
import { transformMessages } from "../lib/engines.ts"
import { _internal as hooksInternal } from "../hooks.ts"

const errOut = "Traceback (most recent call last):\n  File x\nE   ValueError: boom " + "z".repeat(500)
const okOut = "plain result ".repeat(60)

test("purgeErrors: old error collapses to placeholder + recall; fresh error and ok untouched", () => {
  const remember = []
  const msgs = [
    { role: "user", content: "go" },
    { role: "tool", content: errOut }, // old error (index 1 < cutoff 2)
    { role: "tool", content: okOut },
    { role: "tool", content: errOut.replace("boom", "BAM") }, // fresh error — protected zone
    { role: "user", content: "next" },
  ]
  const { messages, stats } = transformMessages(msgs, { engines: { purgeErrors: true }, purgeAfterTurns: 2, remember: (h, t) => remember.push([h, t]) })
  if (stats.purgedCount !== 1) throw new Error(`purgedCount=${stats.purgedCount}`)
  if (!String(messages[1].content).startsWith("[context-thinner: errored output purged")) throw new Error("not stubbed")
  if (!String(messages[1].content).includes("recall:")) throw new Error("no recall in stub")
  if (messages[3].content === messages[1].content) throw new Error("fresh error also purged")
  // lite legitimately strips one trailing space — compare modulo whitespace
  if (String(messages[2].content).replace(/\s+$/, "") !== okOut.replace(/\s+$/, "")) throw new Error("ok output touched")
  if (remember.length !== 1) throw new Error("original not archived")
})

test("purgeErrors: default off — nothing purges without the flag", () => {
  const msgs = [{ role: "user", content: "go" }, { role: "tool", content: errOut }, { role: "tool", content: errOut }, { role: "user", content: "n" }]
  const { stats } = transformMessages(msgs, {})
  if (stats.purgedCount !== 0) throw new Error("purged with flag off")
})

test("structuralOk: detects count/role/id/args violations; passes clean transforms", () => {
  const ok = hooksInternal.structuralOk
  const before = { messages: [
    { role: "user", content: "q" },
    { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "read", arguments: '{"p":"a"}' } }] },
    { role: "tool", tool_call_id: "t1", content: "data" },
  ] }
  const transformed = { messages: JSON.parse(JSON.stringify(before.messages)) }
  transformed.messages[2].content = "[purged]"
  if (!ok(before, transformed)) throw new Error("clean content transform flagged")
  // count violation
  const fewer = { messages: transformed.messages.slice(0, 2) }
  if (ok(before, fewer)) throw new Error("count change passed")
  // id violation
  const reId = JSON.parse(JSON.stringify(transformed.messages))
  reId[2].tool_call_id = "t9"
  if (ok(before, { messages: reId })) throw new Error("id change passed")
  // args violation
  const reArgs = JSON.parse(JSON.stringify(transformed.messages))
  reArgs[1].tool_calls[0].function.arguments = '{"p":"HACKED"}'
  if (ok(before, { messages: reArgs })) throw new Error("args change passed")
  // role violation
  const reRole = JSON.parse(JSON.stringify(transformed.messages))
  reRole[0].role = "tool"
  if (ok(before, { messages: reRole })) throw new Error("role change passed")
})

test("structuralOk: a messages-array snapshot is not silently accepted", () => {
  const ok = hooksInternal.structuralOk
  const body = { messages: [ { role: "user", content: "a" }, { role: "tool", tool_call_id: "x", content: "b" } ] }
  // the pre-fix hook passed JSON.parse(JSON.stringify(body.messages)) — an array. The gate
  // read `beforeObj.messages` (undefined) and returned true, so every violation slipped through.
  const arraySnapshot = JSON.parse(JSON.stringify(body.messages))
  const tampered = JSON.parse(JSON.stringify(body))
  tampered.messages[0].role = "assistant"
  tampered.messages.push({ role: "user", content: "injected" })
  if (ok(arraySnapshot, tampered) !== true) throw new Error("unrecognizable snapshot must fail open, not fail closed")
  // the whole-body snapshot must catch the same tamper
  const bodySnapshot = JSON.parse(JSON.stringify(body))
  if (ok(bodySnapshot, tampered)) throw new Error("whole-body snapshot missed a role flip + push")
})

test("writeBack: replaces the original in every content shape, once", () => {
  const wb = hooksInternal.writeBack
  const original = "the original body text"
  const marked = "[compressed] [context-thinner:recall:deadbeef]"

  // OpenAI string content
  const str = { messages: [{ role: "user", content: original }] }
  wb(str as never, original, marked)
  if (str.messages[0].content !== marked) throw new Error("string content not replaced")

  // Anthropic text block
  const blk = { messages: [{ role: "user", content: [{ type: "text", text: original }] }] }
  wb(blk as never, original, marked)
  if ((blk.messages[0].content as Array<{ text: string }>)[0].text !== marked) throw new Error("text block not replaced")

  // Anthropic tool_result with string content
  const tr = { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: original }] }] }
  wb(tr as never, original, marked)
  if ((tr.messages[0].content as Array<{ content: string }>)[0].content !== marked) throw new Error("tool_result not replaced")

  // an unrelated body is left untouched (no accidental first-match rewrite)
  const other = { messages: [{ role: "user", content: "different text entirely" }] }
  wb(other as never, original, marked)
  if (other.messages[0].content !== "different text entirely") throw new Error("unrelated content rewritten")
})

// Billed savings must price a fresh freeze at the cache-WRITE tier, not plain input: the first
// send of a rewritten prefix pays Anthropic's 1.25x surcharge. The old formula charged every
// restored token at 0.1 (read) from turn one, overstating the benefit on the turn the cache is
// populated. frozenCount counts MESSAGES, so it bounds how many tokens could have been written.
test("billed savings: a freshly frozen prefix is charged the write penalty", () => {
  const billing = hooksInternal.billedSavings
  const warm = billing({ savedTok: 1000, restoredSavedTok: 1000, frozenCount: 0 })
  if (warm !== 100) throw new Error(`warm=${warm} expected 100 (1000 * 0.1)`)
  const fresh = billing({ savedTok: 1000, restoredSavedTok: 1000, frozenCount: 2 })
  if (!(fresh < warm)) throw new Error(`write penalty not applied: fresh=${fresh} warm=${warm}`)
  const expected = Math.round(998 * 0.1 - 2 * 0.25)
  if (fresh !== expected) throw new Error(`fresh=${fresh} expected=${expected}`)
  // a turn with no freeze at all is priced at plain input
  const plain = billing({ savedTok: 500, restoredSavedTok: 0, frozenCount: 0 })
  if (plain !== 500) throw new Error(`plain=${plain}`)
  // a negative turn is never billed as a positive saving
  const loss = billing({ savedTok: -50, restoredSavedTok: 0, frozenCount: 0 })
  if (loss !== -50) throw new Error(`loss=${loss}`)
})
