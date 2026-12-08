// AST-lite code folding — zero-dependency alternative to headroom's tree-sitter
// code_handler.py. web-tree-sitter's WASM loader does not initialize under Bun today
// (probe: empty failure from loadWebAssemblyModule), so folding is done with
// indentation (Python) and brace-depth (JS/TS/Go/Rust/C-style) scans. Same contract as
// the formatters: keep signatures/imports verbatim, fold bodies to a disclosed marker,
// archive the original for recall. Opt-in engine `codeFold` — the latest read of a file
// an agent will EDIT should not be folded (stale reads are already collapsed by
// staleReadsPass); recommended for exploration-heavy sessions.
import { fnv1a32 } from "./engines.js"
import type { FormatterResult } from "./types.ts"

const FOLD_MIN_FILE_LINES = 80
const FOLD_MIN_BODY_LINES = 4
const MIN_SAVINGS = 0.3
const DEF_RE = /^(\s*)(export\s+)?(default\s+)?(async\s+)?(def|class|function|function\*|public|private|protected|static|final)\b|^(\s*)(async\s+)?[A-Za-z_$][\w$]*\s*\([^;{}]*\)\s*\{?\s*$/

function isPySigLine(l: string): boolean {
  return /^\s*(async\s+)?(def|class)\s+\w/.test(l)
}

// Python: fold every def/class body deeper than its signature's indentation.
function foldPython(lines: string[]): { lines: string[]; folded: number } {
  const out = []
  let i = 0
  let folded = 0
  while (i < lines.length) {
    const l = lines[i]
    if (!isPySigLine(l)) {
      out.push(l)
      i++
      continue
    }
    const indent = (l.match(/^\s*/) || [""])[0].length
    let j = i + 1
    while (j < lines.length) {
      const t = lines[j].trim()
      if (t.length > 0) {
        const ind = (lines[j].match(/^\s*/) || [""])[0].length
        if (ind <= indent) break
      }
      j++
    }
    const bodyLines = j - i - 1
    if (bodyLines >= FOLD_MIN_BODY_LINES) {
      out.push(`${l}  [context-thinner: body folded: ${bodyLines} lines]`)
      folded += bodyLines
    } else {
      for (let k = i + 1; k < j; k++) out.push(lines[k])
    }
    i = j
  }
  return { lines: out, folded }
}

// C-style: fold brace bodies of function/class declarations via depth tracking.
function foldBraced(lines: string[]): { lines: string[]; folded: number } {
  const out = []
  let folded = 0
  let i = 0
  while (i < lines.length) {
    const l = lines[i]
    out.push(l)
    if (DEF_RE.test(l) && l.includes("{")) {
      const body = []
      let depth = (l.match(/\{/g) || []).length - (l.match(/\}/g) || []).length
      let j = i + 1
      while (j < lines.length && depth > 0) {
        depth += (lines[j].match(/\{/g) || []).length - (lines[j].match(/\}/g) || []).length
        if (depth > 0) body.push(lines[j])
        j++
      }
      if (body.length >= FOLD_MIN_BODY_LINES) {
        out.pop()
        out.push(`${l}  [context-thinner: body folded: ${body.length} lines]`)
        out.push(`} // context-thinner: end of folded body`)
        folded += body.length
        i = j
        continue
      }
      for (const b of body) out.push(b)
      i = j
      continue
    }
    i++
  }
  return { lines: out, folded }
}

// Route: python by indentation, everything brace-ish by depth. Returns formatter shape
// { text, rememberHash } or null when folding is not worth it (fail-open contract).
export function formatCodeFold(content: string): FormatterResult | null {
  if (typeof content !== "string") return null
  const lines = content.split("\n")
  if (lines.length < FOLD_MIN_FILE_LINES) return null
  const looksPython = /^\s*(def |class |import |from )/m.test(content)
  const looksBraced = (content.match(/\{/g) || []).length > lines.length / 10
  if (!looksPython && !looksBraced) return null
  const r = looksPython && !looksBraced ? foldPython(lines) : foldBraced(lines)
  if (r.folded < 10) return null
  const hash = fnv1a32(content)
  const text = `${r.lines.join("\n")}\n[context-thinner: code folded: ${r.folded} body lines; recall:${hash} origChars=${content.length}]`
  if (text.length >= content.length) return null
  if (1 - text.length / content.length < MIN_SAVINGS) return null
  return { text, rememberHash: hash }
}
