// context-thinner async gateway request hook (Bun, before routing, every provider).
// v0.2: command-aware formatters (correlated via tool_call_id), live-zone freeze
// (headroom rule: transform on first send, freeze afterward → monotonic prompt-cache
// prefix), honest ledger (every request, expansions credited by the recall tool).
// Default OFF. Any error ⇒ undefined ⇒ the original request goes through (fail-open).
import { transformMessages, classify, fnv1a32 } from "./lib/engines.ts"
import { buildCommandMap, formatToolOutput } from "./lib/formatters.ts"
import { countTokens } from "./lib/count.ts"
import { transformBody } from "./lib/body.ts"
import { buildToolIndex, staleReadsPass } from "./lib/toolindex.ts"
import { loadToolState, persistToolState, pruneTools } from "./lib/tools.ts"
import { loadSkills, saveSkills, recordCommands, microSkillsBlock, isFreshSession as isFresh } from "./lib/skills.ts"
import { countMessagesTokens } from "./lib/count.ts"
import { createStore, pruneLedger } from "./lib/store.ts"
import { RETAIN_DAYS, publishStats, recordRow, shouldPrune, markPruned } from "./lib/page.ts"
import { sessionKey, getFrozenAsync, record, persist } from "./lib/freeze.ts"
import type { AgentBody, ChatMessage, FormatterOpts, FuzzyIndexEntry, HookContext, ParsedOptions, RawOptions, TextBlock } from "./lib/types.ts"
import { applyLlmlingua, getLlmlingua, writeBack } from "./lib/llmlingua.ts"
import { appendMeter, meterLine } from "./lib/meter.ts"

const store = createStore()

// Cache-price tiers, Anthropic shape (headroom prefix_tracker anthropic write penalty 1.25):
// a freeze substitution lands in the provider's prompt cache, so its tokens recur at the read
// tier — but the FIRST send of a rewritten prefix pays the 1.25x write surcharge. Billing
// restored tokens at 1.0 (plain input) overstated the benefit on the turn that populates the
// cache, and at 0.1 (read) it understated the very next one. Both are now priced.
const PRICE = { input: 1.0, cacheRead: 0.1, cacheWrite: 1.25 }
const TONE_SUFFIX =
  "\n[context-thinner:tone] Answer concisely: lead with the result or the fix. Keep every code block, command, path and number exact. No filler, no restating the question."

// Price a turn's savings. Three tiers:
//  - tokens never restored are plain input (1.0)
//  - restored tokens already in the provider cache recur at the read tier (0.1)
//  - restored tokens written THIS turn pay the 1.25x write surcharge instead
// frozenCount counts messages, not tokens, so it is only an upper bound on what could have
// been written; an exact split needs per-entry token counts the freeze map does not carry.
export function billedSavings(x: { savedTok: number; restoredSavedTok: number; frozenCount: number }): number {
  const restored = Math.max(0, x.restoredSavedTok || 0)
  const written = Math.min(restored, Math.max(0, x.frozenCount || 0))
  return Math.round(
    (x.savedTok - restored) * PRICE.input +
      (restored - written) * PRICE.cacheRead -
      written * (PRICE.cacheWrite - 1),
  )
}

function applyTerse(body: AgentBody): void {
  const mark = "[context-thinner:tone]"
  if (Array.isArray(body.messages)) {
    const sys = body.messages.find((m) => m && m.role === "system" && typeof m.content === "string")
    if (sys && typeof sys.content === "string" && !sys.content.includes(mark)) sys.content += TONE_SUFFIX
  }
  if (typeof body.system === "string" && body.system.length > 0 && !body.system.includes(mark)) body.system += TONE_SUFFIX
}

function lastUserQuery(body: AgentBody): string {
  if (!Array.isArray(body.messages)) return ""
  for (let i = body.messages.length - 1; i >= 0; i--) {
    const m = body.messages[i]
    if (!m || m.role !== "user") continue
    if (typeof m.content === "string") return m.content.slice(0, 1000)
    if (Array.isArray(m.content)) {
      const t = m.content.find((b) => b && b.type === "text" && typeof b.text === "string") as TextBlock | undefined
      if (t) return t.text.slice(0, 1000)
    }
  }
  return ""
}

// Warn once per distinct message: a misconfigured plugin used to be silent, which reads exactly
// like a working one that saves nothing (audit B8).
const warnedOptions = new Set<string>()
function warnOption(warnings: string[], message: string): void {
  warnings.push(message)
  if (warnedOptions.has(message)) return
  warnedOptions.add(message)
  console.log(`context-thinner: options — ${message}`)
}

const TOP_LEVEL_KEYS = new Set(["enabled", "engines", "maxChars", "minDupLen", "protectNewest", "relevanceMinChars", "minRelevanceSavings", "purgeAfterTurns", "fuzzyThreshold", "toolsMinPrompts", "freezeTtlMs", "coreTools"])
const ENGINE_KEYS = new Set(["dedup", "lite", "truncate", "formatters", "staleReads", "toolsPrune", "purgeErrors", "structuralAssert", "codeFold", "volatileReport", "relevance", "fuzzyDedup", "terseOutput", "llmlingua", "microSkills", "meter"])

function parseOptions(options: RawOptions | undefined): ParsedOptions {
  const o = options || {}
  const warnings: string[] = []
  // A flat engine flag (`{"lite": false}`) is what people write first, and ignoring it made a
  // config that looks applied do nothing: on 2026-12-07 the A/B harness was run with a flat
  // "lossy" set, every key warned, and the run silently used the defaults. Both shapes are now
  // accepted; the nested `engines` object wins where the two disagree.
  const flat: Record<string, unknown> = {}
  for (const key of Object.keys(o)) {
    if (TOP_LEVEL_KEYS.has(key)) continue
    if (ENGINE_KEYS.has(key)) {
      flat[key] = (o as Record<string, unknown>)[key]
      continue
    }
    warnOption(warnings, `unknown option "${key}"`)
  }
  // `enabled` is the one flag that decides whether anything runs, and it used to be read with
  // `=== true`: the string "true" silently disabled the whole plugin. Read it as unknown so the
  // runtime check is honest about what a hand-edited options JSON can contain.
  const rawEnabled: unknown = (o as Record<string, unknown>).enabled
  let enabled = false
  if (rawEnabled === true) enabled = true
  else if (rawEnabled === "true" || rawEnabled === "false") {
    enabled = rawEnabled === "true"
    warnOption(warnings, `enabled was the string "${rawEnabled}"; read as ${enabled} — use a JSON boolean`)
  } else if (rawEnabled !== undefined && rawEnabled !== false) {
    warnOption(warnings, `enabled must be a boolean, got ${typeof rawEnabled}; treated as false`)
  }
  const rawEngines = o.engines
  const enginesOk = rawEngines !== undefined && (typeof rawEngines !== "object" || rawEngines === null || Array.isArray(rawEngines))
  if (enginesOk) warnOption(warnings, "engines must be an object of booleans; ignoring it")
  const e = (rawEngines && typeof rawEngines === "object" && !Array.isArray(rawEngines) ? { ...flat, ...rawEngines } : flat) as NonNullable<RawOptions["engines"]>
  for (const key of Object.keys(e)) if (!ENGINE_KEYS.has(key)) warnOption(warnings, `unknown engine "${key}"`)
  return {
    enabled,
    engines: {
      dedup: e.dedup !== false,
      lite: e.lite !== false,
      truncate: e.truncate !== false,
      formatters: e.formatters !== false,
      staleReads: e.staleReads === true, // opt-in (lossy by design, OmniRoute-style)
      toolsPrune: e.toolsPrune === true, // opt-in: prune never-called tools after N prompts
      purgeErrors: e.purgeErrors === true, // opt-in (leanctx PurgeErrorsStrategy)
      structuralAssert: e.structuralAssert !== false, // leanctx 5-invariant check, on by default
      codeFold: e.codeFold === true, // opt-in: AST-lite fold of tool-result code bodies
      volatileReport: e.volatileReport !== false, // CacheAligner-lite: detect & report, never rewrite
      relevance: e.relevance !== false,
      fuzzyDedup: e.fuzzyDedup === true, // opt-in: near-duplicates are riskier than exact
      terseOutput: e.terseOutput === true, // opt-in: appends a tone suffix to the system prompt
      llmlingua: e.llmlingua === true, // opt-in: model-based prose pruning (tinybert, downloads on first use)
      microSkills: e.microSkills === true, // opt-in: learn repeated shell commands, inject on session start
      meter: e.meter === true, // opt-in: one line per turn telling the model how big its context is
    },
    maxChars: Number.isFinite(o.maxChars) && (o.maxChars as number) >= 200 ? (o.maxChars as number) : 4000,
    minDupLen: Number.isFinite(o.minDupLen) && (o.minDupLen as number) >= 20 ? (o.minDupLen as number) : 120,
    protectNewest: Number.isInteger(o.protectNewest) && (o.protectNewest as number) >= 0 ? (o.protectNewest as number) : 0,
    relevanceMinChars: Number.isFinite(o.relevanceMinChars) && (o.relevanceMinChars as number) >= 400 ? (o.relevanceMinChars as number) : 1200,
    fuzzyThreshold: Number.isFinite(o.fuzzyThreshold) && (o.fuzzyThreshold as number) > 0.8 && (o.fuzzyThreshold as number) <= 1 ? (o.fuzzyThreshold as number) : 0.95,
    toolsMinPrompts: Number.isInteger(o.toolsMinPrompts) && (o.toolsMinPrompts as number) >= 2 ? (o.toolsMinPrompts as number) : 10,
    // Both of these had engine-level defaults but no config surface: purgeAfterTurns could
    // only be exercised from a direct transformMessages call, and minRelevanceSavings was
    // unreachable through the hook. package.json already shipped purgeAfterTurns: 4.
    purgeAfterTurns: Number.isInteger(o.purgeAfterTurns) && (o.purgeAfterTurns as number) >= 1 ? (o.purgeAfterTurns as number) : 4,
    minRelevanceSavings: Number.isFinite(o.minRelevanceSavings) && (o.minRelevanceSavings as number) >= 0 && (o.minRelevanceSavings as number) <= 1 ? (o.minRelevanceSavings as number) : 0.3,
    freezeTtlMs: Number.isFinite(o.freezeTtlMs) && (o.freezeTtlMs as number) >= 60000 ? (o.freezeTtlMs as number) : 300000,
    coreTools: Array.isArray(o.coreTools) ? o.coreTools.map(String) : undefined,
    warnings,
  }
}

// CacheAligner-lite: count messages carrying volatile tokens (ISO timestamps, epoch-ms,
// long random hex). Volatile content can never freeze (hash misses next turn) — report,
// never rewrite (headroom CacheAligner doctrine).
const VOLATILE_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z?|\b1[0-9]{12}\b|\b[0-9a-f]{24,64}\b/g
// leanctx agent-structural invariants, checked BEFORE the transformed body goes out:
// 1. message count preserved  2. tool id linkage unchanged
// 3. tool_use arguments byte-identical  4. roles sequence unchanged
// Violation ⇒ the ORIGINAL request is sent instead (fail-closed to passthrough).
// Narrowing guard for the parsed snapshot. Type guards preserve narrowing, so the
// caller can return the original body without a cast.
function isAgentBody(v: unknown): v is AgentBody {
  if (!v || typeof v !== "object" || !("messages" in v)) return false
  return Array.isArray(v.messages)
}

function structuralOk(before: unknown, body: AgentBody): boolean {
  try {
    if (!isAgentBody(before) || !Array.isArray(body.messages)) return true
    const prev = before.messages
    if (!Array.isArray(prev) || prev.length !== body.messages.length) return false
    for (let i = 0; i < body.messages.length; i++) {
      const a = prev[i]
      const b = body.messages[i]
      if (a.role !== b.role) return false
      const idsA = idsOf(a)
      const idsB = idsOf(b)
      if (idsA.join("|") !== idsB.join("|")) return false
      if (JSON.stringify(a.tool_calls ?? null) !== JSON.stringify(b.tool_calls ?? null)) return false
    }
    return true
  } catch {
    return true // checker bug must never block a request (OmniRoute verifier rule)
  }
}
function idsOf(m: ChatMessage): string[] {
  const ids: string[] = []
  if (m.tool_call_id) ids.push(m.tool_call_id)
  if (Array.isArray(m.tool_calls)) for (const t of m.tool_calls) if (t?.id) ids.push(t.id)
  if (Array.isArray(m.content))
    for (const b of m.content) {
      if (b?.type === "tool_use" && b.id) ids.push(b.id)
      if (b?.type === "tool_result" && b.tool_use_id) ids.push(b.tool_use_id)
    }
  return ids
}

function countVolatile(messages: ChatMessage[]): number {
  let n = 0
  for (const m of messages || []) {
    if (!m || typeof m.content !== "string") continue
    const hits = m.content.match(VOLATILE_RE)
    if (hits && hits.length >= 2) n++
  }
  return n
}

export async function onRequest(body: AgentBody, ctx: HookContext): Promise<AgentBody | undefined> {
  try {
    const cfg = parseOptions(ctx.options)
    if (!cfg.enabled) return undefined
    if (!body || !Array.isArray(body.messages)) return undefined

    const key = sessionKey(ctx, body)
    const frozenMap = await getFrozenAsync(key, cfg.freezeTtlMs) // await disk load — no freeze race on host restart
    const cmdMap = cfg.engines.formatters ? buildCommandMap(body.messages) : null
    const remember = cfg.engines.truncate || cfg.engines.formatters ? (h: string, t: string) => store.remember(h, t) : undefined
    // codeFold lives behind its own opt-in flag, so it has to be threaded through the
    // formatter closure — formatToolOutput only folds when opts.codeFold === true.
    const formatterOpts: FormatterOpts = { codeFold: cfg.engines.codeFold === true }
    const formatter = cfg.engines.formatters
      ? (m: ChatMessage) => {
          const hint = m && m.tool_call_id && cmdMap ? cmdMap.get(m.tool_call_id) : null
          return formatToolOutput(m.content, hint, formatterOpts)
        }
      : null

    if (cfg.engines.terseOutput) applyTerse(body) // idempotent system-prompt suffix (opt-in)
    const query = cfg.engines.relevance ? lastUserQuery(body) : ""
    const fuzzyIndex: FuzzyIndexEntry[] | null = cfg.engines.fuzzyDedup ? [] : null

    const hasBlocks = body.messages.some((m) => m && Array.isArray(m.content))
    if (cfg.engines.microSkills) {
      const sk = await loadSkills(ctx.cwd || "")
      if (isFresh(frozenMap)) {
        const block = microSkillsBlock(sk)
        const sys = Array.isArray(body.messages) ? body.messages.find((m) => m && m.role === "system" && typeof m.content === "string") : null
        if (block && sys && typeof sys.content === "string" && !sys.content.includes("[context-thinner:microskills]")) sys.content += block
      }
      recordCommands(sk, body.messages)
      await saveSkills(ctx.cwd || "", sk)
    }

    // Snapshot the WHOLE body before any transform mutates it. Both the structural gate
    // and the fail-closed fallback need a full AgentBody: a messages-only array cannot be
    // returned to the host, and structuralOk would see `before.messages === undefined`.
    const beforeBody: unknown = structuredClone(body)
    // llmlingua first, on the true originals: its recall archive must be the original (not a
    // partially-lite'd version), and its output has to be freezeable or the model re-runs
    // every turn. It marks its own output, so the engine pass skips those targets.
    const ling = await applyLlmlingua(body, cfg, remember, (m) => console.log(m))
    let out
    if (hasBlocks) {
      out = transformBody(body, { ...cfg, frozenMap, remember, formatter, cmdMap, query, fuzzyIndex })
    } else {
      let stale = 0
      if (cfg.engines.staleReads) {
        stale = staleReadsPass(body.messages, buildToolIndex(body.messages), remember)
      }
      out = transformMessages(body.messages, { ...cfg, frozenMap, remember, formatter, query, fuzzyIndex })
      out.stats.staleReads = stale
    }
    out.stats.llmlinguaCount = ling.count
    // merge llmlingua's freeze pairs: same key scheme the walkers use, so a later turn
    // substitutes these bytes instead of paying for another BERT pass
    for (const pair of ling.fresh) out.fresh.push(pair)
    if (cfg.engines.structuralAssert) {
      if (!structuralOk(beforeBody, body)) {
        console.log("context-thinner: structural invariant violated — original request sent")
        await store.ledger({ t: new Date().toISOString(), kind: "invariant-fail", agent: ctx.agent || "", model: body.model || "" })
        if (!isAgentBody(beforeBody) || !beforeBody.messages) return undefined // snapshot unusable; fail-open
        return beforeBody // leanctx check-before-send: original wins
      }
    }
    out.stats.volatileMsgs = cfg.engines.volatileReport ? countVolatile(body.messages) : 0
    out.stats.toolsPrunedTok = 0
    if (cfg.engines.toolsPrune && Array.isArray(body.tools)) {
      const ts = await loadToolState(key)
      const tr = pruneTools(body, ts, cfg)
      out.stats.toolsPrunedTok = tr ? tr.prunedTokens : 0
      out.stats.toolsPrunedNow = tr && tr.prunedNow ? 1 : 0
      out.stats.toolsRequests = tr ? tr.requests : 0
      await persistToolState(key, ts)
      if (tr && tr.prunedNow) console.log(`context-thinner: pruned ${tr.removed} never-called tools (~${tr.prunedTokens} tok), frozen for session`)
    }
    const after = JSON.stringify(body.messages)
    const beforeMsgs = isAgentBody(beforeBody) && beforeBody.messages ? beforeBody.messages : []
    const inTok = countMessagesTokens(beforeMsgs)
    const outTok = countMessagesTokens(JSON.parse(after))
    const savedTok = inTok - outTok + (out.stats.toolsPrunedTok || 0)
    const restored = out.stats.restoredSavedTok || 0
    const foregone = out.stats.compressionForegoneTok || 0
    const billedSavedEst = billedSavings({
      savedTok,
      restoredSavedTok: out.stats.restoredSavedTok || 0,
      frozenCount: out.stats.frozenCount || 0,
    })
    // headroom FreezeStats.net_benefit_tokens: what freezing actually bought this turn,
    // after paying for the entries that grew the request.
    const netBenefitTok = restored - foregone

    // Aggregate inflation guard (OmniRoute pipelineGuards.guardPipelineInflation): if the
    // whole pipeline made the request BIGGER, the transform is a net loss — send the
    // original instead. Strictly greater and only when the original was non-empty, so a
    // first request that legitimately shrinks is never reverted.
    //
    // toolsPrunedTok counts against the request size too: it is tokens removed from the
    // catalog, so a turn that prunes 8k of tool schemas but grows the messages by 100 is
    // still a win. Comparing messages alone would revert it and re-send the whole catalog.
    const netTok = outTok - (out.stats.toolsPrunedTok || 0)
    if (inTok > 0 && netTok > inTok) {
      console.log(`context-thinner: pipeline inflated the request (${inTok} → ${netTok} tok net of tool pruning) — sending the original`)
      await store.ledger({ t: new Date().toISOString(), kind: "inflation-guard", agent: ctx.agent || "", model: body.model || "", inTok, outTok: netTok })
      if (!isAgentBody(beforeBody) || !beforeBody.messages) return undefined
      return beforeBody
    }

    // The meter goes in last, after the inflation guard has already judged the transform. The line is
    // overhead and is priced as overhead (meterTok): counted as pipeline output it would let a thin
    // turn look like a swollen one and trip the guard.
    if (cfg.engines.meter) {
      const line = meterLine({ ctxTok: inTok, savedTok })
      out.stats.meterTok = appendMeter(body.messages, line) > 0 ? countTokens(line) : 0
    }

    // freeze the fresh (first-send) messages: hash of ORIGINAL → transformed bytes
    for (const [h, text] of out.fresh || []) record(key, frozenMap, h, text)
    // Awaited since the audit (B1): the next request must not read a map whose write has not
    // landed, or the substitution it makes loses the monotonic prefix this map exists to keep.
    await persist(key, frozenMap)

    const row: Record<string, unknown> = {
      t: new Date().toISOString(),
      kind: "request",
      agent: ctx.agent || "",
      model: ctx.model || (body.model || ""),
      session: key,
      proto: ctx.protocol || "",
      inTok,
      outTok,
      savedTok,
      billedSavedEst,
      netBenefitTok,
      ...out.stats,
    }
    await store.ledger(row as never)
    // The page Magpie shows under Plugins → context-thinner, plus the 3-day retention the user asked
    // for. Both are throttled and swallowed: monitoring must never break a request.
    recordRow(row)
    await publishStats({ enabled: cfg.enabled, engines: cfg.engines as unknown as Record<string, unknown> })
    if (shouldPrune()) {
      markPruned()
      void pruneLedger(store.dir, RETAIN_DAYS).catch(() => 0)
    }
    // Log losses too: silence on a negative turn hid exactly the runs that needed eyes.
    // Positive uses "saved", negative says "grew", zero says nothing changed.
    if (savedTok !== 0)
      console.log(
        savedTok > 0
          ? `context-thinner: ${ctx.agent || "?"} ${body.model} saved ~${savedTok} tok (billed est ~${billedSavedEst}; dedup ${out.stats.dedupCount}, fmt ${out.stats.fmtCount}, stale ${out.stats.staleReads || 0}, trunc ${out.stats.truncCount}, frozen ${out.stats.frozenCount})`
          : `context-thinner: ${ctx.agent || "?"} ${body.model} GREW ~${-savedTok} tok (dedup ${out.stats.dedupCount}, fmt ${out.stats.fmtCount}, trunc ${out.stats.truncCount}, frozen ${out.stats.frozenCount})`,
      )
    return body
  } catch {
    return undefined // fail-open: original request
  }
}

export const _internal = { parseOptions, applyTerse, applyLlmlingua, getLlmlingua, structuralOk, writeBack, billedSavings }
