// Single token estimator for the whole plugin: bytes/4.
//
// One unit everywhere is the point. The previous code had two — estimateTokens (bytes/4)
// inside the engines and countMessagesTokens (gpt-4o tokenizer via js-tiktoken) in the
// ledger — and the ledger added them together:
//
//   savedTok = countMessagesTokens(before) - countMessagesTokens(after) + toolsPrunedTok
//
// toolsPrunedTok came from bytes/4, so the terms were on different scales (measured 7 vs
// 16 on the same 60-char sentence, 2.3x apart).
//
// Why bytes/4 wins over the tokenizer: measured on this machine, one tokenizer encode of
// 400 chars costs 19.4 ms versus 0.002 ms here — ~8400x. The engines call this in tight
// loops (fidelity gate, never-worse, relevance), so a tokenizer in that path is not
// viable, and a second unit for the ledger is exactly the bug above. Percentages stay
// reliable; absolute counts are approximate (rtk honesty rule, already documented).
import type { ChatMessage } from "./types.ts"

const enc = new TextEncoder()

export function estimateTokens(s: string): number {
  return Math.ceil(enc.encode(String(s ?? "")).length / 4)
}

// Historical name kept for the call sites that read better as "count".
export function countTokens(text: string): number {
  return estimateTokens(text)
}

// Chat-ML primer: 4 tokens per message on top of the content (OpenAI convention).
export function countMessagesTokens(messages: ChatMessage[]): number {
  const list = messages || []
  let n = 4
  for (const m of list) {
    n += 4
    if (!m) continue
    if (typeof m.content === "string") n += estimateTokens(m.content)
    else if (Array.isArray(m.content)) n += countBlocks(m.content)
  }
  return n
}

function countBlocks(blocks: Array<{ type?: string; text?: string; content?: unknown }>): number {
  let n = 0
  for (const b of blocks) {
    if (!b) continue
    if (b.type === "text" && typeof b.text === "string") n += estimateTokens(b.text)
    else if (b.type === "tool_result") {
      if (typeof b.content === "string") n += estimateTokens(b.content)
      else if (Array.isArray(b.content)) {
        for (const c of b.content as Array<{ type?: string; text?: string }>) {
          if (c?.type === "text" && typeof c.text === "string") n += estimateTokens(c.text)
        }
      }
    }
  }
  return n
}