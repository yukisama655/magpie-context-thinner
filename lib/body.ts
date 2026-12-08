// Protocol-agnostic body walker: handles string-content messages (OpenAI chat) AND
// content-block messages (Anthropic: text blocks, tool_result with string or block
// content) through the same engine chain. Cross-message engines (stale-reads, tool
// index) live in ./toolindex.ts. Also owns cache-aware accounting: savings on
// freeze-restored messages recur at the provider's cache-read price tier (~0.1x
// input) — the ledger reports both gross and billed est.
// Gemini/Responses shapes pass through untouched (documented).
import { estimateTokens, fnv1a32, classify, liteProse, truncateProse, truncMarker, fidelityCheck, neverWorse, DUP_MARKER } from "./engines.js"
import { relevanceFilter, fuzzyMatchOrRegister } from "./semantic.js"
import { buildToolIndex, staleReadsPass } from "./toolindex.js"
import type { AgentBody, BodyStats, ChatMessage, CmdHint, TextBlock, ToolResultBlock, TransformOpts, UnknownBlock } from "./types.ts"
import type { ToolIndex } from "./toolindex.ts"

// Engine options as seen inside the per-message walk: TransformOpts plus the
// resolved numeric defaults and the current message index.
interface EngineOpts extends TransformOpts {
  minDupLen: number
  maxChars: number
  idx: number
  // First index of the live zone (the newest message). Only messages at or after it may be
  // rewritten by a query-dependent engine — see the note in engines.ts (audit A1).
  liveFrom: number
}

function applyEngines(content: string, opts: EngineOpts, seen: Map<string, number>, hint: CmdHint | null | undefined): { content: string; dedup?: boolean; fuzzy?: boolean; truncated?: boolean } {
  if (opts.engines?.dedup !== false && content.length >= opts.minDupLen) {
    if (seen.has(content)) {
      // Content-addressed: a position moves when history is inserted or compacted (audit A3).
      return { content: DUP_MARKER(fnv1a32(content)), dedup: true }
    }
    seen.set(content, opts.idx)
    if (opts.fuzzyIndex) {
      const f = fuzzyMatchOrRegister(opts.fuzzyIndex, content, opts.idx, opts.fuzzyThreshold ?? 0.95)
      if (f !== null) return { content: `[context-thinner:dup~:of ${fnv1a32(content).slice(0, 8)}]`, fuzzy: true }
    }
  }
  const cls = classify(content)
  if (!cls.eligible) return { content }
  let out = content
  if (opts.engines?.lite !== false) {
    const lit = liteProse(out)
    if (lit.savedChars > 0) out = lit.text
  }
  if (opts.engines?.relevance !== false && opts.query && opts.idx >= opts.liveFrom) {
    const rel = relevanceFilter(out, opts.query, opts)
    if (rel && fidelityCheck(out, rel.text).passed) {
      const guarded = neverWorse(out, rel.text)
      if (guarded !== out) {
        // archive the ORIGINAL, not `out`: `out` is already lite'd, so recall would hand back
        // a half-processed version. The marker must describe what was actually dropped.
        const hash = fnv1a32(out)
        if (opts.remember) opts.remember(hash, out)
        out = guarded + truncMarker(hash, out.length)
      }
    }
  }
  let truncated = false
  if (out.length > opts.maxChars && opts.engines?.truncate !== false) {
    const tr = truncateProse(out, opts.maxChars)
    if (tr && fidelityCheck(out, tr.text).passed && neverWorse(out, tr.text) !== out) {
      if (opts.remember) opts.remember(tr.hash, out)
      out = tr.text
      truncated = true
    }
  }
  return { content: out, truncated }
}

// Walk the whole body. Returns { stats, fresh } — same contract as transformMessages.
export function transformBody(body: AgentBody, opts: TransformOpts = {}): { stats: BodyStats; fresh: Array<[string, string]> } {
  const stats: BodyStats = { dedupCount: 0, dedupBytes: 0, liteBytes: 0, truncCount: 0, truncBytes: 0, fmtCount: 0, fmtBytes: 0, frozenCount: 0, restoredSavedTok: 0, staleReads: 0 }
  const fresh: Array<[string, string]> = []
  if (!body || !Array.isArray(body.messages)) return { stats, fresh }
  const seen = new Map<string, number>()
  const fuzzyIndex = opts.fuzzyIndex || null
  const toolIndex = buildToolIndex(body.messages)
  if (opts.engines?.staleReads === true) {
    stats.staleReads = staleReadsPass(body.messages, toolIndex, opts.remember)
  }
  const cmdMap = opts.formatter ? opts.cmdMap : null
  // Live-zone protection (headroom cache economics): the last `protectNewest` messages are
  // what the agent is looking at right now. Rewriting them risks the turn and, on a
  // provider prefix cache, buys nothing. Same rule as transformMessages: keepFrom is an
  // exclusive bound, and protected messages never register in `seen` either.
  const protectNewest = Math.max(0, opts.protectNewest ?? 0)
  const keepFrom = body.messages.length - protectNewest
  // Only the newest message is untouched bytes; rewriting an older one changes a cached prefix
  // (audit A1). Same rule as transformMessages.
  const liveFrom = body.messages.length - Math.max(protectNewest, 1)
  // purgeErrors on the block path (audit B2, 2026-12-08): the string walker had it and the block
  // walker did not, so an Anthropic-shaped body never dropped dead error output.
  if (opts.engines?.purgeErrors === true && body.messages.length > (opts.purgeAfterTurns ?? 4)) {
    const cutoff = body.messages.length - (opts.purgeAfterTurns ?? 4)
    const purge = (text: string): string | null => {
      if (text.length < 400 || text.includes("[context-thinner:")) return null
      if (classify(text).reason !== "error-like") return null
      const hash = fnv1a32(text)
      if (opts.remember) opts.remember(hash, text)
      stats.purgedBytes = (stats.purgedBytes || 0) + text.length
      stats.purgedCount = (stats.purgedCount || 0) + 1
      return `[context-thinner: errored output purged for compaction; recall:${hash} origChars=${text.length}]`
    }
    for (let i = 0; i < cutoff; i++) {
      const m = body.messages[i]
      if (!m || m.role === "system") continue
      if (typeof m.content === "string") {
        const next = purge(m.content)
        if (next) m.content = next
        continue
      }
      if (!Array.isArray(m.content)) continue
      for (const b of m.content) {
        if (!b) continue
        if (b.type === "text" && typeof b.text === "string") {
          const next = purge(b.text)
          if (next) b.text = next
        } else if (b.type === "tool_result") {
          if (typeof b.content === "string") {
            const next = purge(b.content)
            if (next) b.content = next
          } else if (Array.isArray(b.content)) {
            for (const inner of b.content) {
              if (inner && inner.type === "text" && typeof inner.text === "string") {
                const next = purge(inner.text)
                if (next) inner.text = next
              }
            }
          }
        }
      }
    }
  }
  for (let i = 0; i < body.messages.length; i++) {
    if (i >= keepFrom) continue
    const m = body.messages[i]
    if (!m || m.role === "system") continue
    const engineOpts = { ...opts, minDupLen: opts.minDupLen ?? 120, maxChars: opts.maxChars ?? 4000, idx: i, liveFrom, engines: opts.engines, fuzzyIndex }
    if (typeof m.content === "string") {
      const before = m.content
      const origHash = fnv1a32(m.role + "\u0000" + before)
      if (frozenCheck(m as ChatMessage & { content: string }, origHash, engineOpts, stats)) continue
      const hint = m.tool_call_id && cmdMap ? cmdMap.get(m.tool_call_id) : null
      runFormatterOrEngines(m as ChatMessage & { content: string }, "content", hint, engineOpts, seen, stats, opts)
      recordIfChanged(origHash, before, m.content, fresh)
      continue
    }
    if (!Array.isArray(m.content)) continue
    for (const b of m.content) {
      if (!b) continue
      if (b.type === "text" && typeof b.text === "string" && b.text.length > 0) {
        const before = b.text
        const origHash = fnv1a32(m.role + "\u0000text\u0000" + before)
        if (frozenCheckBlock(b as TextBlock, "text", origHash, engineOpts, stats)) continue
        if (before.includes("[context-thinner:")) {
          stats.frozenCount++
          continue
        }
        const r = applyEngines(before, engineOpts, seen, null)
        creditEngineBytes(stats, before, r)
        b.text = r.content
        if (r.dedup) stats.dedupCount++
        if (r.fuzzy) stats.fuzzyCount = (stats.fuzzyCount || 0) + 1
        recordIfChanged(origHash, before, b.text, fresh)
      } else if (b.type === "tool_result") {
        const hint = cmdMap ? cmdMap.get(b.tool_use_id as string) : null
        if (typeof b.content === "string" && b.content.length > 0) {
          const before = b.content
          const origHash = fnv1a32("tool\u0000" + before)
          if (before.includes("[context-thinner:")) {
            stats.frozenCount++
            continue
          }
          const adapter = { content: before, tool_call_id: b.tool_use_id }
          runFormatterOrEngines(adapter, "content", hint, engineOpts, seen, stats, opts)
          b.content = adapter.content // write the transformed text back into the block
          recordIfChanged(origHash, before, b.content, fresh)
        } else if (Array.isArray(b.content)) {
          for (const inner of b.content) {
            if (inner && inner.type === "text" && typeof inner.text === "string" && inner.text.length > 0) {
              if (inner.text.includes("[context-thinner:")) {
                stats.frozenCount++
                continue
              }
              const r = applyEngines(inner.text, engineOpts, seen, null)
              creditEngineBytes(stats, inner.text, r)
              inner.text = r.content
              if (r.dedup) stats.dedupCount++
            }
          }
        }
      }
    }
  }
  return { stats, fresh }
}

function frozenCheck(m: ChatMessage & { content: string }, origHash: string, opts: EngineOpts, stats: BodyStats): boolean {
  const fm = opts.frozenMap
  if (fm && fm.has(origHash)) {
    const stored = fm.get(origHash)
    creditFreeze(estimateTokens(m.content), estimateTokens(stored!), stats)
    m.content = stored!
    stats.frozenCount++
    return true
  }
  return m.content.includes("[context-thinner:") ? ((stats.frozenCount++), true) : false
}

function frozenCheckBlock(block: TextBlock, kind: string, origHash: string, opts: EngineOpts, stats: BodyStats): boolean {
  const fm = opts.frozenMap
  if (fm && fm.has(origHash)) {
    const stored = fm.get(origHash)
    creditFreeze(estimateTokens(block.text), estimateTokens(stored!), stats)
    block.text = stored!
    stats.frozenCount++
    return true
  }
  return false
}

// headroom FreezeStats.net_benefit_tokens: a stored entry longer than the original is a
// real cost. Splitting the two directions keeps a regression visible instead of clamping
// it to zero (tokens_preserved − compression_foregone).
function creditFreeze(origTok: number, storedTok: number, stats: BodyStats): void {
  const delta = origTok - storedTok
  if (delta > 0) stats.restoredSavedTok += delta
  else stats.compressionForegoneTok = (stats.compressionForegoneTok || 0) + -delta
}

// Freeze only what actually changed: an identity entry can never be substituted (the
// lookup key is the hash of the ORIGINAL), so recording it only burns one of MAX_ENTRIES
// and evicts an entry that would have paid off next turn.
function recordIfChanged(origHash: string, before: string, after: string, fresh: Array<[string, string]>): void {
  if (after !== before) fresh.push([origHash, after])
}

// Attribute a transform's savings to the engine that actually caused them. The block path used
// to add the whole delta to liteBytes regardless of which engine fired, so a dedup or truncate
// win showed up in the ledger as prose-lightening — the per-engine counts then contradicted it.
function creditEngineBytes(
  stats: BodyStats,
  before: string,
  r: { content: string; dedup?: boolean; fuzzy?: boolean; truncated?: boolean },
): void {
  const delta = Math.max(0, before.length - r.content.length)
  if (r.dedup) stats.dedupBytes += delta
  else if (r.truncated) stats.truncBytes += delta
  else stats.liteBytes += delta
}

function runFormatterOrEngines(
  m: { content: string; tool_call_id?: string },
  _kind: string,
  hint: CmdHint | null | undefined,
  engineOpts: EngineOpts,
  seen: Map<string, number>,
  stats: BodyStats,
  opts: TransformOpts,
): "changed-continue" | "done" {
  // Same gate as the string walker: `formatters: false` must disable them here too.
  if (opts.formatter && opts.engines?.formatters !== false) {
    const fmt = opts.formatter({ content: m.content, tool_call_id: m.tool_call_id }, hint)
    if (fmt && fmt.rememberHash && fmt.text !== m.content && neverWorse(m.content, fmt.text) !== m.content) {
      stats.fmtBytes += m.content.length - fmt.text.length
      stats.fmtCount++
      if (engineOpts.remember) engineOpts.remember(fmt.rememberHash, m.content)
      m.content = fmt.text
      return "changed-continue"
    }
  }
  const before = m.content
  const r = applyEngines(m.content, engineOpts, seen, hint)
  if (r.dedup) {
    stats.dedupCount++
    stats.dedupBytes += Math.max(0, before.length - r.content.length)
  }
  if (r.truncated) {
    stats.truncCount++
    stats.truncBytes += Math.max(0, before.length - r.content.length)
  }
  if (r.content !== before) {
    m.content = r.content
  }
  return "done"
}
