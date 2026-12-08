// Tool-schema pruning (paritok top-k frozen + TokenEconomizer toolprune, gateway form).
// A coding harness re-sends its whole tool catalog every request — dsh ≈ 8.6k tokens of
// fixed cost per turn. Rules, conservative on purpose:
//  - count requests per session; tools actually called are learned from assistant
//    tool_calls / tool_use blocks in the conversation history
//  - only after `minPrompts` requests in the session, tools NEVER called so far may be
//    pruned — ONCE — and the pruned set then stays byte-stable for the session
//    (paritok freeze rule: changing the tool list again would bust the prompt cache)
//  - `coreTools` are never pruned; the client keeps its own catalog, so the next
//    session starts fresh — pruning is reversible by construction
// Fail-open: any unexpected shape leaves body.tools untouched.
import { join } from "node:path"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { estimateTokens } from "./engines.js"
import { storeDir } from "./store.js"
import type { AgentBody, ChatMessage, ToolPruneOpts, ToolPruneResult, ToolState } from "./types.ts"

const DEFAULT_CORE = [
  "read", "write", "edit", "bash", "shell", "glob", "grep", "search", "list", "run",
  "execute", "command", "terminal", "file", "browser", "computer",
]

export function emptyToolState(): ToolState {
  return { requests: 0, called: [], pruned: false, removed: [] }
}

function stateFile(sessionKey: string): string {
  return join(storeDir(), "tools", `${sessionKey}.json`)
}

export async function loadToolState(sessionKey: string): Promise<ToolState> {
  const state = emptyToolState()
  try {
    const raw = await readFile(stateFile(sessionKey), "utf8")
    const obj = JSON.parse(raw)
    if (obj && typeof obj === "object") Object.assign(state, obj)
  } catch {}
  return state
}

export async function persistToolState(sessionKey: string, state: ToolState): Promise<void> {
  try {
    await mkdir(join(storeDir(), "tools"), { recursive: true })
    await writeFile(stateFile(sessionKey), JSON.stringify(state))
  } catch {}
}

// Learn called tool names from the conversation (assistant tool_calls + tool_use blocks).
export function collectCalledTools(messages: ChatMessage[] | undefined): Set<string> {
  const called = new Set<string>()
  for (const m of messages || []) {
    if (!m) continue
    if (Array.isArray(m.tool_calls)) for (const tc of m.tool_calls) if (tc?.function?.name) called.add(String(tc.function.name))
    if (Array.isArray(m.content))
      for (const b of m.content) if (b && b.type === "tool_use" && b.name) called.add(String(b.name))
  }
  return called
}

// Decide + apply. Mutates body.tools when pruning fires. Returns stats:
// { prunedNow, prunedTokens, requests, learned } or null when nothing applies.
export function pruneTools(body: AgentBody, state: ToolState, opts: ToolPruneOpts = {}): ToolPruneResult | null {
  if (!body || !Array.isArray(body.tools) || body.tools.length === 0) return null
  const core = (opts.coreTools || DEFAULT_CORE).map((s) => String(s).toLowerCase())
  const isCore = (name: string): boolean => {
    const n = String(name || "").toLowerCase()
    return core.some((c) => n === c || n.includes(c))
  }
  const minPrompts = opts.toolsMinPrompts ?? 10
  state.requests = (state.requests || 0) + 1
  const learned = collectCalledTools(body.messages)
  for (const name of learned) if (!state.called.includes(name)) state.called.push(name)
  if (state.pruned) {
    const before = estimateTokens(JSON.stringify(body.tools))
    // drop only the REMOVED names — a tool the client adds mid-session survives
    const removedSet = new Set(state.removed)
    body.tools = body.tools.filter((t) => {
      const name = t?.function?.name || t?.name || ""
      return !removedSet.has(name)
    })
    const after = estimateTokens(JSON.stringify(body.tools))
    return { prunedNow: false, prunedTokens: Math.max(0, before - after), requests: state.requests, learned: learned.size }
  }
  if (state.requests < minPrompts) return { prunedNow: false, prunedTokens: 0, requests: state.requests, learned: learned.size }
  // decide once: prune never-called, non-core tools; freeze the set for the session
  const pruned = []
  for (const t of body.tools) {
    const name = t?.function?.name || t?.name || ""
    if (state.called.includes(name) || isCore(name)) continue
    pruned.push(name)
  }
  if (pruned.length === 0) return { prunedNow: false, prunedTokens: 0, requests: state.requests, learned: learned.size }
  const before = estimateTokens(JSON.stringify(body.tools))
  const removedSet = new Set(pruned)
  body.tools = body.tools.filter((t) => !removedSet.has(t?.function?.name || t?.name || ""))
  const after = estimateTokens(JSON.stringify(body.tools))
  state.pruned = true
  state.removed = pruned
  return { prunedNow: true, prunedTokens: Math.max(0, before - after), removed: pruned.length, requests: state.requests, learned: learned.size }
}
