// Shared types for context-thinner. Chat-message shapes cover the two protocols the
// walker handles (OpenAI chat string-content and Anthropic block-content); anything
// else passes through untouched by design.

export interface ToolCall {
  id?: string
  type?: string
  function?: { name?: string; arguments?: string }
}

export interface TextBlock {
  type: "text"
  text: string
}

export interface ToolUseBlock {
  type: "tool_use"
  id?: string
  name?: string
  input?: unknown
}

export interface ToolResultBlock {
  type: "tool_result"
  tool_use_id?: string
  content?: string | Array<{ type?: string; text?: string }>
}

// Unknown-shape content block: the walker only rewrites the known kinds above and
// passes every other block through untouched, so the fields here are intentionally
// loose mirrors of the known shapes (they keep union property access typecheckable).
export interface UnknownBlock {
  type?: string
  text?: string
  id?: string
  name?: string
  input?: unknown
  tool_use_id?: string
  content?: string | Array<{ type?: string; text?: string }>
  [k: string]: unknown
}

export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock | UnknownBlock

export interface ChatMessage {
  role?: string
  content?: string | ContentBlock[] | null
  tool_calls?: ToolCall[]
  tool_call_id?: string
  [k: string]: unknown
}

export interface ToolDef {
  type?: string
  function?: { name?: string; [k: string]: unknown }
  name?: string
  [k: string]: unknown
}

export interface AgentBody {
  model?: string
  messages?: ChatMessage[]
  tools?: ToolDef[]
  system?: string
  [k: string]: unknown
}

export interface EngineFlags {
  dedup?: boolean
  lite?: boolean
  truncate?: boolean
  formatters?: boolean
  staleReads?: boolean
  relevance?: boolean
  fuzzyDedup?: boolean
  terseOutput?: boolean
  llmlingua?: boolean
  toolsPrune?: boolean
  codeFold?: boolean
  microSkills?: boolean
  purgeErrors?: boolean
  volatileReport?: boolean
  structuralAssert?: boolean
  meter?: boolean
}

export interface TransformStats {
  dedupCount: number
  dedupBytes: number
  liteBytes: number
  truncCount: number
  truncBytes: number
  fmtCount: number
  fmtBytes: number
  frozenCount: number
  restoredSavedTok: number
  // tokens_preserved − compression_foregone (headroom FreezeStats.net_benefit_tokens):
  // freeze substitution that makes the request BIGGER is a real cost, not a zero.
  compressionForegoneTok: number
  staleReads: number
  fuzzyCount: number
  relevanceCount: number
  relevanceBytes: number
  purgedCount: number
  purgedBytes: number
  // post-transform hook accounting, filled in after the engine pass
  llmlinguaCount?: number
  volatileMsgs?: number
  toolsPrunedTok?: number
  toolsPrunedNow?: number
  toolsRequests?: number
  // The meter's own cost, set by the hook after the transform pass.
  meterTok?: number
}

// Stats of the block-protocol walker (transformBody): a strict subset of TransformStats.
export interface BodyStats {
  dedupCount: number
  dedupBytes: number
  liteBytes: number
  truncCount: number
  truncBytes: number
  fmtCount: number
  fmtBytes: number
  frozenCount: number
  restoredSavedTok: number
  compressionForegoneTok?: number
  staleReads: number
  fuzzyCount?: number
  llmlinguaCount?: number
  volatileMsgs?: number
  toolsPrunedTok?: number
  toolsPrunedNow?: number
  toolsRequests?: number
  purgedCount?: number
  purgedBytes?: number
  // The meter's own cost, set by the hook after the transform pass.
  meterTok?: number
}

// {name, args} of the shell command that produced a tool result (correlated upstream
// via tool_call_id → assistant tool_calls).
export interface CmdHint {
  name: string
  args: string
}

// One registered entry of the fuzzy near-duplicate index (k-word shingle hashes).
export interface FuzzyIndexEntry {
  sh: Set<string>
  firstIdx: number
}

// Extra options accepted by the command-aware formatter router (formatToolOutput).
export interface FormatterOpts {
  codeFold?: boolean
}

export interface TransformOpts {
  protectNewest?: number
  minDupLen?: number
  maxChars?: number
  relevanceMinChars?: number
  minRelevanceSavings?: number
  fuzzyThreshold?: number
  purgeAfterTurns?: number
  engines?: EngineFlags
  query?: string
  fuzzyIndex?: FuzzyIndexEntry[] | null
  frozenMap?: Map<string, string> | null
  remember?: (hash: string, text: string) => void
  // second argument is the message index (transformMessages) or the CmdHint
  // correlated via tool_call_id (transformBody) — formatters may ignore it
  formatter?: ((m: ChatMessage, i?: number | CmdHint | null) => FormatterResult | null) | null
  cmdMap?: Map<string, CmdHint> | null
}

export interface FormatterResult {
  text: string
  rememberHash?: string
}

export interface FidelityResult {
  passed: boolean
  failedInvariant?: string
  token?: string
}

// ---- Hook-level config (hooks.ts parseOptions)

export interface RawOptions {
  enabled?: boolean
  engines?: EngineFlags | null
  maxChars?: number
  minDupLen?: number
  protectNewest?: number
  relevanceMinChars?: number
  minRelevanceSavings?: number
  fuzzyThreshold?: number
  toolsMinPrompts?: number
  purgeAfterTurns?: number
  freezeTtlMs?: number
  coreTools?: string[]
}

export interface ParsedOptions {
  enabled: boolean
  engines: EngineFlags
  maxChars: number
  minDupLen: number
  protectNewest: number
  relevanceMinChars: number
  minRelevanceSavings: number
  purgeAfterTurns: number
  fuzzyThreshold: number
  toolsMinPrompts: number
  freezeTtlMs: number
  coreTools?: string[]
  // Options that were accepted but look wrong (wrong type, unknown key). Reported once per
  // distinct message so a misconfigured plugin is visible instead of silently off (audit B8).
  warnings: string[]
}

// Gateway hook context: only the fields context-thinner reads; everything else is ignored.
export interface HookContext {
  options?: RawOptions
  cwd?: string
  agent?: string
  model?: string
  protocol?: string
  session?: string
  [k: string]: unknown
}

// ---- Tool-schema pruning state (lib/tools.ts, persisted per session)
export interface ToolState {
  requests: number
  called: string[]
  pruned: boolean
  removed: string[]
}

export interface ToolPruneOpts {
  coreTools?: string[]
  toolsMinPrompts?: number
}

export interface ToolPruneResult {
  prunedNow: boolean
  prunedTokens: number
  requests: number
  learned: number
  removed?: number
}

// ---- Micro-skills state (lib/skills.ts, persisted per cwd)
export interface SkillState {
  cwd: string
  cmds: Record<string, number>
}

// ---- Usage-ledger row (lib/store.ts, append-only usage.jsonl)
export interface LedgerRow {
  t: string
  kind: string
  agent?: string
  model?: string
  session?: string
  proto?: string
  inTok?: number
  outTok?: number
  savedTok?: number
  billedSavedEst?: number
  [k: string]: unknown
}

export type { FidelityResult as FidelityCheckResult }
