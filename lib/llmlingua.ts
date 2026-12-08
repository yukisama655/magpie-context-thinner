// LLMLingua-2 prose pruning — the only model-backed engine, so it lives apart from the
// deterministic ones. Lazy import, fail-open: if the package or its 57 MB BERT weights are
// unavailable the engine reports 0 and the request flow is untouched.
//
// Runs BEFORE the deterministic engine pass, on the true originals:
//  1. Recall fidelity — after lite/truncate/relevance the text is already rewritten, so the
//     archive would hold a partially-transformed version and origChars would describe the
//     wrong baseline.
//  2. Freezing — a BERT forward pass per target is the most expensive thing here. The output
//     is deterministic for a given input, so it must be freezeable or it re-runs every turn.
//
// Output is marked with "[context-thinner:", which makes the walkers' already-formatted guard
// skip these targets, so the engines never double-process them.
import { countTokens } from "./count.js"
import { fnv1a32, fidelityCheck, classify } from "./engines.js"
import type { AgentBody, ParsedOptions } from "./types.ts"

// The llmlingua-2 package's own types don't match the real runtime shape: the factory
// returns a wrapper whose inner compressor exposes compress(text, {rate}) — typed loosely.
interface LLMLinguaCompressor {
  compress(text: string, opts: { rate: number }): Promise<string | { compressed_prompt?: string }>
}

const MIN_TARGET_CHARS = 1500
const RATE = 0.5

let compressor: LLMLinguaCompressor | false | null = null // memoized: instance | false | null

export async function getLlmlingua(logger: (msg: string) => void): Promise<LLMLinguaCompressor | false | null> {
  if (compressor !== null) return compressor
  try {
    const mod = await import("@atjsh/llmlingua-2")
    const factory = mod.LLMLingua2 && mod.LLMLingua2.WithBERTMultilingual
    if (typeof factory !== "function") throw new Error("WithBERTMultilingual factory not found")
    // js-tiktoken must be injected — verified against @atjsh/llmlingua-2-2@3.0.0
    const { encodingForModel } = await import("js-tiktoken")
    const out = await factory("atjsh/llmlingua-2-js-tinybert-meetingbank", {
      transformerJSConfig: { device: "cpu", dtype: "fp32" },
      oaiTokenizer: encodingForModel("gpt-4o"),
      logger: () => {},
    })
    // the factory returns a wrapper {promptCompressor, model, tokenizer, config} —
    // the compress methods live on the inner PromptCompressor instance
    const inner = (out && typeof out === "object" && out.promptCompressor ? out.promptCompressor : out) as unknown as LLMLinguaCompressor | null | undefined
    if (!inner || typeof inner.compress !== "function") throw new Error("compress() not found on factory result")
    compressor = inner
    logger("context-thinner: llmlingua-2 (tinybert) loaded")
  } catch (e) {
    compressor = false // fail-open: engine permanently off, request flow untouched
    logger(`context-thinner: llmlingua-2 unavailable (${e && (e as { message?: string }).message})`)
  }
  return compressor
}

// Test seam: inject a fake compressor so the contract can be pinned without downloading the
// 57 MB weights. `null` clears it back to the lazy-import path.
export function setCompressorForTest(c: LLMLinguaCompressor | false | null): void {
  compressor = c
}

interface Target {
  content: string
  freezeKey: string
}

export async function applyLlmlingua(
  body: AgentBody,
  cfg: ParsedOptions,
  remember: ((hash: string, text: string) => void) | undefined,
  logger: (msg: string) => void,
): Promise<{ count: number; fresh: Array<[string, string]> }> {
  const fresh: Array<[string, string]> = []
  if (cfg.engines.llmlingua !== true) return { count: 0, fresh }
  const enc = await getLlmlingua(logger)
  if (!enc || typeof enc.compress !== "function") return { count: 0, fresh }

  const targets = collectTargets(body)
  let count = 0
  for (const target of targets) {
    try {
      const out = await enc.compress(target.content, { rate: RATE })
      const text = typeof out === "string" ? out : out && out.compressed_prompt
      if (typeof text !== "string" || text.length >= target.content.length) continue
      if (countTokens(text) >= countTokens(target.content)) continue
      // Fidelity gate (audit B3, 2026-12-08): the README claimed this applied and it did not —
      // a BERT rewrite could drop a URL, a SHA or a number. The same gate the deterministic
      // engines use now runs before anything is written back.
      if (!classify(target.content).eligible) continue
      if (!fidelityCheck(target.content, text).passed) continue
      // archive the TRUE original — the caller has not touched this text yet
      const hash = fnv1a32(target.content)
      if (remember) remember(hash, target.content)
      const marked = `${text}\n[context-thinner:recall:${hash} origChars=${target.content.length}]`
      writeBack(body, target.content, marked)
      fresh.push([target.freezeKey, marked])
      count++
    } catch {
      continue // fail-open per target
    }
  }
  return { count, fresh }
}

// Freeze keys must match the walkers exactly or a later turn cannot substitute these bytes:
// message → role+NUL+content, text block → role+NUL+"text"+NUL+text, tool_result → "tool"+NUL+content.
function collectTargets(body: AgentBody): Target[] {
  const targets: Target[] = []
  for (const m of body.messages || []) {
    if (!m || m.role === "system") continue
    const live = (s: string) => s.length > MIN_TARGET_CHARS && !s.includes("[context-thinner:")
    if (typeof m.content === "string" && live(m.content))
      targets.push({ content: m.content, freezeKey: fnv1a32(m.role + "\u0000" + m.content) })
    if (Array.isArray(m.content))
      for (const b of m.content) {
        if (!b) continue
        if (b.type === "text" && typeof b.text === "string" && live(b.text))
          targets.push({ content: b.text, freezeKey: fnv1a32(m.role + "\u0000text\u0000" + b.text) })
        if (b.type === "tool_result" && typeof b.content === "string" && live(b.content))
          targets.push({ content: b.content, freezeKey: fnv1a32("tool\u0000" + b.content) })
      }
  }
  return targets
}

// Replace the exact original string with `marked` wherever it lives (message content, text
// block, or tool_result content). Identity comparison, so a target is written back once.
export function writeBack(body: AgentBody, original: string, marked: string): void {
  for (const m of body.messages || []) {
    if (!m) continue
    if (m.content === original) {
      m.content = marked
      return
    }
    if (Array.isArray(m.content))
      for (const b of m.content) {
        if (!b) continue
        if (b.type === "text" && b.text === original) {
          b.text = marked
          return
        }
        if (b.type === "tool_result" && b.content === original) {
          b.content = marked
          return
        }
      }
  }
}