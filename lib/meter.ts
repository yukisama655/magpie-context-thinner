// The meter: one line appended to the tail of the conversation, so the model can see how big the
// context it is carrying has become. The idea comes from microsoft/FreeHand (src/freehand/prompt.md):
// that harness tells the model nothing about how to manage its context, but it does append a meter
// after every turn, and the model decides what to do with it.
//
// Two rules hold here, both of them this plugin's own.
//
// The line goes at the TAIL, inside the newest user message. Everything before it stays
// byte-identical, which is the property the freeze engine exists to protect: a line placed earlier
// would move the prefix and cost the provider's cache on every turn.
//
// It carries two numbers and no more. Measured on this machine, the full line (context, saving,
// blocks reused, hook time) cost 24 tokens a turn; dropping the last two took it to about 13, and
// those two are what the model can act on least. No price and no window size either: the plugin
// knows neither, and an invented number would be worse than no number.
import type { ChatMessage } from "./types.ts"

export const METER_MARK = "[context-thinner:meter]"

export interface MeterFacts {
  ctxTok: number
  savedTok: number
}

const k = (v: number): string =>
  v >= 1e6 ? `${Math.round(v / 1e5) / 10}M` : v >= 1e3 ? `${Math.round(v / 100) / 10}k` : String(Math.round(v))

export function meterLine(f: MeterFacts): string {
  const ctx = Math.max(0, Math.round(f.ctxTok))
  const saved = Math.max(0, Math.round(f.savedTok))
  const pct = ctx > 0 ? Math.round((saved / ctx) * 1000) / 10 : 0
  return `${METER_MARK} ctx ${k(ctx)} tok · cut ${k(saved)} (${pct}%)`
}

const hasMark = (c: unknown): boolean =>
  typeof c === "string"
    ? c.includes(METER_MARK)
    : Array.isArray(c) && c.some((b) => b && (b as { type?: string }).type === "text" && String((b as { text?: string }).text || "").includes(METER_MARK))

// Appends to the newest USER message and to nothing else: a tool result belongs to the harness, and
// the system prompt is the prefix that must not move. Returns the characters added, or 0 when there
// was no place to put it -- a request that starts with a tool result gets no meter rather than a
// misplaced one.
export function appendMeter(messages: ChatMessage[], line: string): number {
  if (!Array.isArray(messages) || !line) return 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== "user") continue
    if (hasMark(m.content)) return 0 // idempotent: a retried request must not stack lines
    if (typeof m.content === "string") {
      m.content = m.content.length ? `${m.content}\n\n${line}` : line
      return line.length + 2
    }
    if (Array.isArray(m.content)) {
      m.content.push({ type: "text", text: line })
      return line.length
    }
    return 0
  }
  return 0
}
