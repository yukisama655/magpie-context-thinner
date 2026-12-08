// Micro-skills (TokenEconomizer micro-skills, heuristic gateway form): learn the shell
// commands a project actually runs (from bash/shell tool calls), persist per cwd, and
// on a session's FIRST request inject the top repeated commands into the system prompt.
// Deterministic heuristics only — no model calls, no conversation content stored, just
// command lines. Opt-in engine `microSkills`.
import { join, dirname } from "node:path"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { fnv1a32 } from "./engines.js"
import { storeDir } from "./store.js"
import type { ChatMessage, SkillState } from "./types.ts"

export const MAX_CMDS = 40
export const MIN_REPEATS = 2
export const TOP_INJECT = 6
// test alias so the cap can be asserted without restating the number
export const MAX_CMDS_FOR_TEST = MAX_CMDS

// Credentials reach a shell command line far more often than people expect: `curl -H
// "Authorization: Bearer …"`, `TOKEN=… npm run build`, `--password …`. The learned shape is
// persisted and later injected into a system prompt, so the secret must never be stored
// (audit B9). Redaction runs on write AND on inject, so a store written by an older version
// cannot leak either.
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/(authorization\s*[:=]\s*(?:bearer|basic|token)\s+)\S+/gi, "$1<redacted>"],
  [/((?:^|[\s"'=])(?:--)?(?:token|api[_-]?key|secret|password|passwd|pwd|access[_-]?key)\s*[=:]\s*)\S+/gi, "$1<redacted>"],
  [/((?:^|\s)--?(?:token|api-key|password|passwd|secret)\s+)\S+/gi, "$1<redacted>"],
  [/\b(?:sk|rk)-[A-Za-z0-9_-]{10,}\b/g, "<redacted>"],
  [/\bgh[pousr]_[A-Za-z0-9]{10,}\b/g, "<redacted>"],
  [/\b[A-Za-z0-9+/_=-]{32,}\b/g, "<redacted>"],
]

export function redactCommand(cmd: string): string {
  let out = cmd
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement)
  return out
}

function skillsDir() {
  return join(storeDir(), "skills")
}

function skillsFile(cwd: string): string {
  return join(skillsDir(), `cwd-${fnv1a32(cwd || "unknown")}.json`)
}

export async function loadSkills(cwd: string): Promise<SkillState> {
  try {
    const obj = JSON.parse(await readFile(skillsFile(cwd), "utf8"))
    if (obj && typeof obj === "object" && typeof obj.cmds === "object") return obj
  } catch {}
  return { cwd: cwd || "", cmds: {} }
}

export async function saveSkills(cwd: string, state: SkillState): Promise<void> {
  try {
    await mkdir(dirname(skillsFile(cwd)), { recursive: true })
    await writeFile(skillsFile(cwd), JSON.stringify(state))
  } catch {}
}

// Record shell command lines from assistant tool_calls / tool_use blocks.
export function recordCommands(state: SkillState, messages: ChatMessage[]): void {
  for (const m of messages || []) {
    if (!m) continue
    const calls: Array<{ name?: string; arguments?: unknown }> = []
    if (Array.isArray(m.tool_calls)) for (const tc of m.tool_calls) if (tc?.function) calls.push(tc.function)
    if (Array.isArray(m.content))
      for (const b of m.content) if (b && b.type === "tool_use" && b.name) calls.push({ name: b.name, arguments: b.input })
    for (const c of calls) {
      const name = String(c.name || "").toLowerCase()
      if (!/^(bash|shell|sh|zsh|exec|run|terminal)$/.test(name)) continue
      const input = argInput(c.arguments)
      const cmd = String(input.command ?? input.cmd ?? input.script ?? "").trim()
      if (cmd.length < 4 || cmd.length > 200) continue
      const key = redactCommand(cmd).split(/\s+/).slice(0, 6).join(" ") // first 6 tokens = command shape
      state.cmds[key] = (state.cmds[key] || 0) + 1
    }
  }
  const entries = Object.entries(state.cmds)
  if (entries.length > MAX_CMDS) {
    entries.sort((a, b) => b[1] - a[1])
    state.cmds = Object.fromEntries(entries.slice(0, MAX_CMDS))
  }
}

function argInput(args: unknown): Record<string, unknown> {
  if (args && typeof args === "object") return args as Record<string, unknown>
  try {
    return JSON.parse((args as string) || "{}")
  } catch {
    return {}
  }
}

// Build the injection block for a session's first request. Empty when nothing repeats
// ≥ MIN_REPEATS yet (a single run proves nothing about a project's workflow).
export function microSkillsBlock(state: SkillState): string | null {
  const entries = Object.entries(state.cmds || {})
    .filter(([, n]) => n >= MIN_REPEATS)
    .sort((a, b) => b[1] - a[1])
    .slice(0, TOP_INJECT)
  if (entries.length === 0) return null
  const lines = entries.map(([cmd, n]) => `- ${redactCommand(cmd)} (×${n})`)
  return `\n[context-thinner:microskills] Commands previously run in this project (most frequent first):\n${lines.join("\n")}`
}

export function isFreshSession(frozenMap: Map<string, string> | null | undefined) {
  return frozenMap && frozenMap.size === 0
}
