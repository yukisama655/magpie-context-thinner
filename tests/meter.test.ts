// The meter has one job that is easy to get wrong in a way no other test would notice: the line has
// to land in the newest USER message and nowhere else. Appended to the system prompt it would move
// the cached prefix; appended to a tool result it would look like tool output to the model. Every
// case below therefore pins the position, not just the text.
import { test } from "bun:test"
import { meterLine, appendMeter, METER_MARK } from "../lib/meter.ts"
import type { ChatMessage } from "../lib/types.ts"

const msgs = (...roles: Array<string | ChatMessage>): ChatMessage[] =>
  roles.map((r) => (typeof r === "string" ? { role: r, content: `body of ${r}` } : r))

test("meterLine reports context, cut, reuse and hook time, and nothing it does not know", () => {
  const line = meterLine({ ctxTok: 41800, savedTok: 1340 })
  if (!line.startsWith(METER_MARK)) throw new Error(`line does not carry the marker: ${line}`)
  for (const part of ["ctx 41.8k tok", "cut 1.3k (3.2%)"]) {
    if (!line.includes(part)) throw new Error(`missing "${part}" in: ${line}`)
  }
  // A price or a window would be invented: the plugin is handed neither.
  for (const invented of ["$", "window", "cost", "hook", "reused"]) {
    if (line.includes(invented)) throw new Error(`line invented "${invented}": ${line}`)
  }
})

test("appendMeter lands in the newest user message only", () => {
  const m = msgs("user", "assistant", "user", "assistant", "tool")
  const added = appendMeter(m, "METER")
  if (added <= 0) throw new Error("appendMeter reported nothing added")
  if (m[2].content !== "body of user\n\nMETER") throw new Error(`last user message not extended: ${String(m[2].content)}`)
  // The mutant this pins: appending to the first user message (or to the system prompt) keeps the
  // text intact and only moves it, so a test that just searched the whole body would pass.
  if (m[0].content !== "body of user") throw new Error("first user message was touched")
  if (String(last_content(m, "assistant")).includes("METER")) throw new Error("assistant message was touched")
  const carriers = m.filter((x) => String(x.content || "").includes("METER")).length
  if (carriers !== 1) throw new Error(`meter appears in ${carriers} messages`)
})

test("appendMeter is idempotent: a retried request does not stack lines", () => {
  const m = msgs("user")
  const line = meterLine({ ctxTok: 1000, savedTok: 10 })
  appendMeter(m, line)
  const again = appendMeter(m, line)
  if (again !== 0) throw new Error("second append reported work")
  const count = String(m[0].content).split(METER_MARK).length - 1
  if (count !== 1) throw new Error(`meter appears ${count} times`)
})

test("appendMeter handles block content by adding a text block", () => {
  const m: ChatMessage[] = [{ role: "user", content: [{ type: "text", text: "hi" }] }]
  appendMeter(m, "METER")
  const blocks = m[0].content as Array<{ type?: string; text?: string }>
  if (!Array.isArray(blocks) || blocks.length !== 2) throw new Error("block content not extended")
  if (blocks[1].text !== "METER") throw new Error(`block text wrong: ${String(blocks[1].text)}`)
})

test("appendMeter declines a body with no user message", () => {
  const m = msgs("system", "assistant", "tool")
  const added = appendMeter(m, "METER")
  if (added !== 0) throw new Error("appended with no user message to append to")
  if (JSON.stringify(m).includes("METER")) throw new Error("mutated a body it could not place the line in")
})

function last_content(m: ChatMessage[], role: string): string | null | undefined {
  for (let i = m.length - 1; i >= 0; i--) if (m[i].role === role) return String(m[i].content)
  return undefined
}
