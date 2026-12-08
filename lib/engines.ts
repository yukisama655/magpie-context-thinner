// Pure engine functions — no I/O, deterministic. Run in Bun (hooks.js) and tests.
// v0.2: fidelity gate v2 (OmniRoute CRITICAL_KINDS port, survival ratio, anti-ReDoS
// bounded quantifiers, verifier fail-open), classify v2 (leanctx calibration).
// Evidence: token-optimize/docs/token-cost-repos-matrix-2026-10-31.md

import { relevanceFilter, fuzzyMatchOrRegister } from "./semantic.js"
import { estimateTokens } from "./count.js"
import type { ChatMessage, TransformOpts, TransformStats, FidelityResult } from "./types.ts"

const enc = new TextEncoder()

// Re-exported so existing callers (eval, index, tools) keep one import site; the
// implementation now lives in count.ts next to the real tokenizer.
export { estimateTokens }

// FNV-1a 32-bit, hex — deterministic store keys without crypto dependency.
export function fnv1a32(s: string): string {
  let h = 0x811c9dc5
  const b = enc.encode(s)
  for (let i = 0; i < b.length; i++) {
    h ^= b[i]
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, "0")
}

// ---- Loss-tolerance router (leanctx-calibrated: ERROR > CODE > STRUCTURED > PROSE)
const CODE_LINE_PREFIXES = ["import ", "from ", "def ", "class ", "function", "const ", "let ", "var ", "package ", "pub fn", "fn ", "#include", "using "]
const JSON_KEY_RE = /"[^"\n]{1,64}"\s*:/

export function classify(content: unknown): { eligible: boolean; reason: string } {
  if (typeof content !== "string" || content.length === 0)
    return { eligible: false, reason: "non-string-or-empty" }
  const t = content.trim()
  if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]")))
    return { eligible: false, reason: "json" }
  if (content.includes("```")) return { eligible: false, reason: "code-fence" }
  // high-entropy blobs (base64 payloads, minified dumps, long random hex) — headroom
  // entropy-preservation doctrine: never touch what a model cannot re-derive.
  // Length alone is not entropy: a 5000-char run of "y" must NOT be protected. Guard:
  // the run must be ≥200 chars AND carry > 5.0 bits/char Shannon entropy (base64 of
  // real data ≈ 5.8-6.0; English ≈ 4.1). First failure caught by our own test suite.
  const blob = content.match(/[A-Za-z0-9+/]{200,}={0,2}/)
  if (blob && shannonBitsPerChar(blob[0]) > 5.0) return { eligible: false, reason: "entropy-blob" }
  const hexrun = content.match(/[0-9a-f]{96,}/)
  if (hexrun && shannonBitsPerChar(hexrun[0]) > 3.5) return { eligible: false, reason: "entropy-blob" }
  if (/Traceback \(most recent call last\):/.test(content) || /^\s*(Error|Exception|FATAL)\b/m.test(content))
    return { eligible: false, reason: "error-like" }
  // code shape: several lines opening with language keywords (leanctx _CODE_LINE_PREFIXES idea)
  const lines = content.split("\n")
  if (lines.length >= 5) {
    let codeLines = 0
    for (const ln of lines) if (CODE_LINE_PREFIXES.some((p) => ltrim(ln).startsWith(p))) codeLines++
    if (codeLines / lines.length > 0.5) return { eligible: false, reason: "code-shape" }
  }
  // structured: leanctx calibration — ≥1 "key": per 1000 chars, min 200 chars
  if (content.length >= 200) {
    const keys = (content.match(new RegExp(JSON_KEY_RE.source, "g")) || []).length
    if (keys / (content.length / 1000) >= 1) return { eligible: false, reason: "structured" }
  }
  return { eligible: true, reason: "prose" }
}

function shannonBitsPerChar(s: string): number {
  const freq = new Map<string, number>()
  for (const ch of s) freq.set(ch, (freq.get(ch) || 0) + 1)
  let h = 0
  for (const c of freq.values()) {
    const p = c / s.length
    h -= p * Math.log2(p)
  }
  return h
}

function ltrim(s: string): string {
  return s.replace(/^\s+/, "")
}

// ---- Fidelity gate v2 (OmniRoute CRITICAL_KINDS port; bounded quantifiers, anti-ReDoS)
// Critical kinds: 100% required. Soft kinds: survival ratio ≥ 95%.
const CRITICAL_RES = {
  url: /https?:\/\/[^\s"'<>)]{1,200}/g,
  sha_hex: /\b[0-9a-f]{7,40}\b/g,
  env_var: /\b[A-Z][A-Z0-9_]{2,30}=[^\s]{1,80}/g,
  // Was `(?:[\w.@-]+[/\\]){1,}[\w.@-]{1,80}` — an unbounded inner `+` inside a `+` group.
  // Ambiguous split → the engine backtracks across every start offset: measured 7.5 s on
  // 100 KB of prose, 25 s on 200 KB, so a single large tool result stalled the whole request
  // (the fuzz pass took 154 s for 42 cases). `[\w.@-]` and `[/\\]` are disjoint, so the
  // unambiguous form below matches the same paths in one linear pass. Each component is
  // bounded to 80 chars, matching the original's final-segment bound.
  file_path: /(?:[A-Za-z]:)?[\w.@-]{1,80}(?:[/\\][\w.@-]{1,80})+/g,
}
const SOFT_RES = {
  number: /\d[\d.,:T-]{0,40}/g,
  version: /\bv?\d+\.\d+(?:\.\d+)?[\w.-]{0,20}/g,
  const_case: /\b[A-Z][A-Z0-9_]{2,30}\b/g,
  dotted_identifier: /\b\w+(?:\.\w+){2,20}\b/g,
}

function uniq(a: string[]): string[] {
  return Array.from(new Set(a))
}

export function fidelityCheck(original: string, filtered: string, opts: { minSurvivalPercent?: number } = {}): FidelityResult {
  try {
    const minRatio = (opts.minSurvivalPercent ?? 95) / 100
    for (const [kind, re] of Object.entries(CRITICAL_RES)) {
      for (const tok of uniq(original.match(re) || [])) {
        if (!filtered.includes(tok)) return { passed: false, failedInvariant: kind, token: tok.slice(0, 60) }
      }
    }
    for (const [kind, re] of Object.entries(SOFT_RES)) {
      const needles = uniq(original.match(re) || [])
      if (needles.length === 0) continue
      let survived = 0
      for (const n of needles) if (filtered.includes(n)) survived++
      if (survived / needles.length < minRatio)
        return { passed: false, failedInvariant: kind + "@ratio", token: `${survived}/${needles.length}` }
    }
    return { passed: true }
  } catch {
    return { passed: true } // verifier bug must never block compression (OmniRoute fail-open)
  }
}

// rtk-style never-worse guard, byte-estimate form.
export function neverWorse(original: string, filtered: string): string {
  return estimateTokens(filtered) < estimateTokens(original) ? filtered : original
}

// ---- Prose helpers
export function liteProse(text: string): { text: string; savedChars: number } {
  // collapse mid-line runs only: line-LEADING whitespace is indentation — semantic in
  // failure blocks, diffs and code — never touched (own eval caught the damage)
  const out = text.replace(/(\S)[ \t]{3,}(?=\S)/g, "$1 ").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n")
  return { text: out, savedChars: text.length - out.length }
}

export function truncMarker(hash: string, origChars: number): string {
  return `\n[context-thinner:recall:${hash} origChars=${origChars}]`
}

export function truncateProse(text: string, maxChars: number): { text: string; hash: string; origChars: number } | null {
  if (text.length <= maxChars) return null
  const hash = fnv1a32(text)
  const head = text.slice(0, Math.floor(maxChars * 0.6))
  const tail = text.slice(-Math.floor(maxChars * 0.25))
  return { text: head + truncMarker(hash, text.length) + tail, hash, origChars: text.length }
}

// Content-addressed on purpose (audit A3, 2026-12-08): a message POSITION moves whenever the
// history is inserted, forked or compacted, so `dup:of #3` could point at a different message on
// the next turn. The hash of the duplicated content never moves.
export const DUP_MARKER = (hash: string): string => `[context-thinner:dup:of ${hash.slice(0, 8)}]`
export const _internal = { fnv1a32, CRITICAL_RES, SOFT_RES, DUP_MARKER, JSON_KEY_RE, shannonBitsPerChar }

// ---- Whole-array transform (chat protocol)
// opts: { protectNewest, minDupLen, maxChars, frozenMap: Map<origHash, transformedText>, remember, formatter }
// frozenMap (headroom freeze): a message whose ORIGINAL content hash is present gets
// its stored transformed text substituted verbatim — byte-identical to the cached
// prefix, immune to config drift. remember(hash, text) after all gates pass.
export function transformMessages(messages: ChatMessage[], opts: TransformOpts = {}): { messages: ChatMessage[]; stats: TransformStats; fresh: Array<[string, string]> } {
  const protectNewest = Math.max(0, opts.protectNewest ?? 0) // live-zone default (cache economics)
  const minDupLen = opts.minDupLen ?? 120
  const maxChars = opts.maxChars ?? 4000
  const frozenMap = opts.frozenMap instanceof Map ? opts.frozenMap : null
  const remember = typeof opts.remember === "function" ? opts.remember : null
  // engines.formatters must be honoured here too. hooks.ts only builds the closure when the
  // flag is on, but the walker is also called directly (eval, tests, embedders) and used to
  // format regardless — so `formatters: false` did not disable them on that path.
  const formatter = opts.engines?.formatters !== false && typeof opts.formatter === "function" ? opts.formatter : null
  const stats = { dedupCount: 0, dedupBytes: 0, liteBytes: 0, truncCount: 0, truncBytes: 0, fmtCount: 0, fmtBytes: 0, frozenCount: 0, restoredSavedTok: 0, compressionForegoneTok: 0, staleReads: 0, fuzzyCount: 0, relevanceCount: 0, relevanceBytes: 0, purgedCount: 0, purgedBytes: 0 }
  // purgeErrors (leanctx PurgeErrorsStrategy port, opt-in): an errored tool output is
  // useful context for a few turns, then dead weight — the fact of the error survives
  // in a placeholder, the bulk goes to recall. Runs BEFORE freeze lookup so the purged
  // bytes freeze on first send.
  if (opts.engines?.purgeErrors === true && messages.length > (opts.purgeAfterTurns ?? 4)) {
    const cutoff = messages.length - (opts.purgeAfterTurns ?? 4)
    const rememberPurge = typeof opts.remember === "function" ? opts.remember : null
    for (let i = 0; i < cutoff; i++) {
      const m = messages[i]
      if (!m || typeof m.content !== "string" || m.content.length < 400) continue
      if (m.content.includes("[context-thinner:")) continue
      const cls = classify(m.content)
      if (cls.reason !== "error-like") continue
      const hash = fnv1a32(m.content)
      if (rememberPurge) rememberPurge(hash, m.content)
      stats.purgedBytes += m.content.length
      stats.purgedCount++
      m.content = `[context-thinner: errored output purged for compaction; recall:${hash} origChars=${m.content.length}]`
    }
  }
  const fresh: Array<[string, string]> = [] // indices whose (possibly transformed) content must be recorded
  if (!Array.isArray(messages) || messages.length <= protectNewest) return { messages, stats, fresh }

  const keepFrom = messages.length - protectNewest
  // Live zone (audit A1, 2026-12-08): the newest message is bytes the provider has never seen,
  // so transforming it cannot invalidate a prefix cache. An OLDER message was already sent and
  // is already cached; rewriting it against the CURRENT query changes bytes mid-prefix and
  // throws the cache away — measured: the same text became 1864 vs 1784 chars for two queries.
  const liveFrom = messages.length - Math.max(protectNewest, 1)
  const seen = new Map<string, number>()
  for (let i = 0; i < keepFrom; i++) {
    const m = messages[i]
    if (!m || typeof m.content !== "string") continue
    if (m.role === "system") continue // system prompts: never touched
    const before = m.content
    const origHash = fnv1a32(m.role + "\u0000" + before)
    if (frozenMap && frozenMap.has(origHash)) {
      const stored = frozenMap.get(origHash)
      const delta = estimateTokens(before) - estimateTokens(stored!)
      // A stored entry LONGER than the original makes the request bigger. That is a real
      // regression, not a zero, so it goes to compression_foregone instead of being clamped.
      if (delta > 0) stats.restoredSavedTok += delta
      else stats.compressionForegoneTok += -delta
      m.content = stored! // substitute stored transformed bytes
      stats.frozenCount++
      continue
    }
    // already-formatted guard: content carrying our marker was processed in a prior
    // pass — re-running engines on it must be a no-op (idempotency + cache stability).
    // Not frozen: the hash of marked content matches nothing we stored (we key on the
    // ORIGINAL), so recording it would only burn one of MAX_ENTRIES.
    if (m.content.includes("[context-thinner:")) {
      stats.frozenCount++
      continue
    }
    // engines.dedup gates the exact-duplicate branch here exactly as it does in the block
    // walker. Skipping the gate meant `dedup: false` collapsed duplicates anyway.
    if (opts.engines?.dedup !== false && m.content.length >= minDupLen && seen.has(m.content)) {
      const marker = DUP_MARKER(fnv1a32(m.content))
      stats.dedupBytes += m.content.length - marker.length
      stats.dedupCount++
      m.content = marker
      fresh.push([origHash, m.content])
      continue
    }
    // fuzzyDedup's gate is the fuzzyIndex argument itself: hooks.ts only builds one when the
    // opt-in flag is on, so a non-null index already means the caller opted in.
    if (m.content.length >= minDupLen && opts.fuzzyIndex) {
      const f = fuzzyMatchOrRegister(opts.fuzzyIndex, m.content, i, opts.fuzzyThreshold ?? 0.95)
      if (f !== null) {
        if (remember) remember(fnv1a32(m.content), m.content)
        stats.fuzzyCount++
        m.content = `[context-thinner:dup~:of ${fnv1a32(m.content).slice(0, 8)}]`
        fresh.push([origHash, m.content])
        continue
      }
    }
    // command-aware formatter first (tool results): test runners, git, json, logs.
    // Formatters are exempt from the fidelity gate BY DESIGN: their loss is always
    // disclosed inline (marker/count) and the original is archived (rememberHash is
    // mandatory) — the snip/rtk recovery contract, not the prose gate.
    if (formatter) {
      const fmt = formatter(m, i)
      if (fmt && fmt.rememberHash && fmt.text !== m.content && neverWorse(m.content, fmt.text) !== m.content) {
        stats.fmtBytes += m.content.length - fmt.text.length
        stats.fmtCount++
        if (remember) remember(fmt.rememberHash, m.content)
        m.content = fmt.text
        fresh.push([origHash, m.content])
        continue
      }
    }
    if (m.content.length >= minDupLen) seen.set(m.content, i)
    const cls = classify(m.content)
    if (!cls.eligible) continue
    if (opts.engines?.lite !== false) {
      const lit = liteProse(m.content)
      if (lit.savedChars > 0) {
        stats.liteBytes += lit.savedChars
        m.content = lit.text
      }
    }
    if (opts.engines?.relevance !== false && opts.query && i >= liveFrom) {
      const rel = relevanceFilter(m.content, opts.query, opts)
      if (rel && fidelityCheck(m.content, rel.text).passed) {
        const guarded = neverWorse(m.content, rel.text)
        if (guarded !== m.content) {
          const rh = fnv1a32(m.content)
          if (remember) remember(rh, m.content)
          stats.relevanceCount++
          stats.relevanceBytes += m.content.length - guarded.length
          m.content = guarded + truncMarker(rh, m.content.length)
        }
      }
    }
    // Same flag check as the block walker: `truncate: false` must mean no truncation on both
    // paths. Without it the string path truncated anyway, so turning the engine off silently
    // did nothing for OpenAI-shaped bodies.
    if (m.content.length > maxChars && opts.engines?.truncate !== false) {
      const tr = truncateProse(m.content, maxChars)
      if (tr && fidelityCheck(m.content, tr.text).passed) {
        const guarded = neverWorse(m.content, tr.text)
        if (guarded !== m.content) {
          stats.truncBytes += m.content.length - guarded.length
          stats.truncCount++
          if (remember) remember(tr.hash, m.content) // after gates (v0.1 wart fixed)
          m.content = guarded
        }
      }
    }
    // Only a real transform is worth freezing. An identity entry (content unchanged)
    // can never be substituted — it just burns one of MAX_ENTRIES and evicts a live one.
    if (m.content !== before) fresh.push([origHash, m.content])
  }
  return { messages, stats, fresh }
}
