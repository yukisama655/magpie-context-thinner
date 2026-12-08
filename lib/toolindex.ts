// Tool-call index + stale-read collapsing, shared by both walkers.
// Extracted from body.ts so each module stays under the 300-line cap.
// Semantics: OmniRoute read-lifecycle (opt-in) — a file Read superseded by a
// strictly-later Read/Write of the same exact path collapses to a stub; the
// latest access stays intact. Conservative: known tool names, exact paths,
// fail-open on any unexpected shape.
import { fnv1a32 } from "./engines.js"
import type { ChatMessage, ToolResultBlock, UnknownBlock } from "./types.ts"

// tool_use index across protocols: tool-call id → resolved op/path/name.
export interface ToolIndexEntry {
  op: "read" | "write" | null
  path: string | null
  name: string
}
export type ToolIndex = Map<string, ToolIndexEntry>

const READ_TOOLS: Record<string, true> = { read: true, view: true, cat: true, open: true, read_file: true, readfile: true, get_file: true, load_file: true, show_file: true }
const WRITE_TOOLS: Record<string, true> = { write: true, edit: true, create: true, write_file: true, edit_file: true, apply_patch: true, str_replace: true, multi_edit: true, save_file: true, insert: true, remove: true }
const PATH_KEYS = ["file_path", "path", "filePath", "filename", "file", "target_file"]

function toolOp(name: string): "read" | "write" | null {
  if (READ_TOOLS[name]) return "read"
  if (WRITE_TOOLS[name]) return "write"
  return null
}

function toolPath(input: unknown): string | null {
  if (!input || typeof input !== "object") return null
  const obj = input as Record<string, unknown>
  for (const k of PATH_KEYS) {
    const v = obj[k]
    if (typeof v === "string" && v.length > 0) return v
  }
  return null
}

function argInput(args: unknown): Record<string, unknown> {
  if (args && typeof args === "object") return args as Record<string, unknown>
  try {
    return JSON.parse((args as string) || "{}")
  } catch {
    return {}
  }
}

// tool_use index across protocols: id → {op: "read"|"write"|null, path}
export function buildToolIndex(messages: ChatMessage[]): ToolIndex {
  const idx = new Map<string, ToolIndexEntry>()
  for (const m of messages || []) {
    if (!m) continue
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (!tc?.id || !tc.function) continue
        const input = argInput(tc.function.arguments)
        const name = String(tc.function.name || "").toLowerCase()
        const path = toolPath(input)
        const op = toolOp(name)
        idx.set(tc.id, { op, path, name })
      }
    }
    if (Array.isArray(m.content)) {
      for (const b of m.content) {
        if (!b || b.type !== "tool_use" || !b.id) continue
        const name = String(b.name || "").toLowerCase()
        const path = toolPath(b.input)
        const op = toolOp(name)
        idx.set(b.id, { op, path, name })
      }
    }
  }
  return idx
}

// Collapse superseded reads. Mutates string contents and tool_result block texts.
// Returns count collapsed. A read at position i collapses iff a strictly-later
// position j > i touches the same exact path (read or write). opt-in.
export function staleReadsPass(messages: ChatMessage[], toolIndex: ToolIndex, remember?: (hash: string, text: string) => void): number {
  const lastTouch = new Map<string, number>() // path → last position touching it
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (!m) continue
    // A path is touched by the CALL, not only by its result. Counting results alone missed
    // every write issued in an assistant tool_calls block (OpenAI) or a tool_use block
    // (Anthropic) until its result came back — so read→write on one path never collapsed,
    // and only read→read did. Both shapes are scanned here.
    const ids: Array<string | undefined> = []
    if (m.tool_call_id) ids.push(m.tool_call_id)
    if (Array.isArray(m.content)) for (const b of m.content) if (b?.type === "tool_result") ids.push(b.tool_use_id)
    if (Array.isArray(m.tool_calls)) for (const tc of m.tool_calls) ids.push(tc?.id)
    if (Array.isArray(m.content)) for (const b of m.content) if (b?.type === "tool_use") ids.push(b.id)
    for (const id of ids) {
      const info = toolIndex.get(id as string)
      if (!info?.path) continue
      lastTouch.set(info.path, Math.max(lastTouch.get(info.path) ?? -1, i))
    }
  }
  let collapsed = 0
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (!m) continue
    const ids: Array<[string | undefined, string] | [string | undefined, string, ToolResultBlock | UnknownBlock]> = []
    if (m.tool_call_id) ids.push([m.tool_call_id, "content"])
    if (Array.isArray(m.content)) for (const b of m.content) if (b?.type === "tool_result") ids.push([b.tool_use_id, "block", b])
    for (const [id, kind, block] of ids) {
      const info = toolIndex.get(id as string)
      if (!info || info.op !== "read" || !info.path) continue
      const last = lastTouch.get(info.path) ?? -1
      if (last <= i) continue // this read IS the latest — keep intact
      const original = kind === "block" ? blockText(block as ToolResultBlock | UnknownBlock) : m.content
      if (typeof original !== "string" || original.length < 200) continue
      const hash = fnv1a32(original)
      const stub = `[context-thinner: stale read of ${info.path} — superseded by a later access to the same path; recall:${hash} origChars=${original.length}]`
      const reduced = original.length - stub.length
      if (reduced <= 0) continue
      if (remember) remember(hash, original)
      if (kind === "block") setBlockText(block as ToolResultBlock | UnknownBlock, stub)
      else m.content = stub
      collapsed++
    }
  }
  return collapsed
}

export function blockText(block: ToolResultBlock | UnknownBlock): string | null {
  if (typeof block.content === "string") return block.content
  if (Array.isArray(block.content)) {
    return block.content
      .filter((c) => c && c.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("\n")
  }
  return null
}

export function setBlockText(block: ToolResultBlock | UnknownBlock, text: string): void {
  if (typeof block.content === "string") block.content = text
  else if (Array.isArray(block.content)) {
    let put = false
    for (const c of block.content) {
      if (c && c.type === "text" && typeof c.text === "string" && !put) {
        c.text = text
        put = true
      } else if (c && c.type === "text") c.text = ""
    }
    if (!put) block.content = text
  }
}