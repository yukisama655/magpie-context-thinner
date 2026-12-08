// Formatter pack #2 — grep/rg, pipe-tables (docker/kubectl), package-install noise.
// Same contract as formatters.js: fail-open, disclosed omissions, original archived.
// Semantics ported from rtk core (Apache-2.0) and snip filters (MIT) with inline gold
// tests in tests/fmt-more.test.js.
import { fnv1a32 } from "./engines.js"
import type { FormatterResult } from "./types.ts"

const marker = (hash: string, orig: number): string => `\n[context-thinner:recall:${hash} origChars=${orig}]`
const CAP = 120

function out(text: string, origLen: number, hash: string) {
  return { text, rememberHash: hash ?? fnv1a32(text), origLen }
}

// rg/grep: group matches per file, cap per-file lines, count the rest.
// Only fires on the classic `path:line:text` shape with enough volume.
export function formatGrep(raw: string): FormatterResult | null {
  const lines = raw.split("\n").filter((l) => l.length > 0)
  if (lines.length < 20) return null
  const byFile = new Map<string, string[]>()
  for (const l of lines) {
    const m = l.match(/^([^:\s][^:]{0,180}):(\d+):(.*)$/)
    if (!m) return null // any non-matching line → not grep output (fail-safe)
    const file = m[1]
    if (!byFile.has(file)) byFile.set(file, [])
    byFile.get(file)!.push(m[2])
  }
  if (byFile.size < 2) return null
  const perFileCap = 8
  const parts = []
  let shown = 0
  for (const [file, lns] of byFile) {
    const uniqLines = Array.from(new Set(lns))
    const head = uniqLines.slice(0, perFileCap)
    shown += head.length
    parts.push(`${file}: ${uniqLines.length} matches (lines ${head.join(", ")}${uniqLines.length > perFileCap ? ` … +${uniqLines.length - perFileCap} more` : ""})`)
  }
  const hash = fnv1a32(raw)
  const text = `${parts.join("\n")}${marker(hash, raw.length)}\n[${shown}/${lines.length} match lines shown]`
  if (text.length >= raw.length) return null
  return out(text, raw.length, hash)
}

// Uniform pipe-tables (docker ps, kubectl get, ls -l style): keep the header and the
// first rows, count the tail — disclosed. Fires only when ≥15 rows share the column count.
export function formatTable(raw: string): FormatterResult | null {
  const lines = raw.split("\n").filter((l) => l.includes("|"))
  if (lines.length < 16) return null
  const widths = lines.map((l) => l.split("|").length)
  const modal = Math.max(...widths)
  if (widths.filter((w) => w === modal).length / widths.length < 0.9) return null
  const header = lines[0]
  const rows = lines.slice(1)
  const keep = 10
  const hash = fnv1a32(raw)
  const text = `${header}\n${rows.slice(0, keep).join("\n")}\n| … ${rows.length - keep} more rows (context-thinner:recall:${hash} origChars=${raw.length}) |`
  if (text.length >= raw.length) return null
  return out(text, raw.length, hash)
}

// npm/pnpm/yarn install: strip progress bars/spinner noise, keep warnings, errors,
// audit verdicts and the added-packages verdict.
export function formatInstall(raw: string): FormatterResult | null {
  const lines = raw.split("\n")
  if (lines.length < 20) return null
  let noise = 0
  const kept = []
  for (const l of lines) {
    const t = l.trim()
    const isNoise =
      /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(t) ||
      /^\[[#=\- ]+\]/.test(t) ||
      /^\(?\d+\/\d+\)?[\s\d/|\\=#%-]*$/.test(t)
    if (isNoise) {
      noise++
      continue
    }
    kept.push(l)
  }
  if (noise < 10) return null
  const hash = fnv1a32(raw)
  const text = `${kept.join("\n")}\n[context-thinner: ${noise} progress/noise lines removed; recall:${hash} origChars=${raw.length}]`
  if (text.length >= raw.length) return null
  return out(text, raw.length, hash)
}
