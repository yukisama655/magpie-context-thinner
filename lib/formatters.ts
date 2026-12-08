// Command-aware output formatters — gateway-side. Unlike rtk/snip we never rewrite a
// command: we observe which command produced a tool result (correlated via
// tool_call_id → assistant tool_calls) and compress the already-executed output.
// Every lossy formatter carries a disclosed recall marker; originals go to the store.
// Semantics ported from: snip cargo-test.yaml (terminal state machine, spoof case,
// cap 150 + keep-the-count), rtk pytest_cmd.rs (failure blocks, XPASS surfacing),
// with inline gold tests under tests/ and eval/.
import { fnv1a32 } from "./engines.js"
import { formatGrep, formatTable, formatInstall } from "./fmt-more.js"
import { formatCodeFold } from "./codefold.js"
import type { ChatMessage, CmdHint, ContentBlock, FormatterOpts, FormatterResult } from "./types.ts"

const CAP_FAILURE_LINES = 150 // snip: cap must never eat the final count line

const RUNNERS = {
  pytest: { cmd: /(^|\s)(python -m )?pytest(\s|$)/ },
  jest: { cmd: /(^|\s)(jest|vitest)(\s|$)/ },
  gotest: { cmd: /(^|\s)go test(\s|$)/ },
  cargotest: { cmd: /(^|\s)cargo test(\s|$)/ },
}
type RunnerKey = keyof typeof RUNNERS

// Lines that ARE the runner's own verdict — the only lines we ever drop in the
// results region, and the only lines we trust for counts (snip spoof rule).
const PASS_LINE = {
  pytest: /\s(PASSED|SKIPPED|XFAIL|XPASS)(\s+\[\s*\d+%\])?\s*$|^(\s+)?[\w./:\[\]-]+ +\.+ +(PASSED|SKIPPED|XFAIL|XPASS)/,
  jest: /^(\s*)(PASS|✓|√)(?!\s*\()/,
  gotest: /^=== RUN|^--- PASS|^=== PAUSE|^=== CONT|^    --- PASS/,
  cargotest: /^test \S+ \.\.\. ok$|^\.\.\.$/,
}
const SUMMARY_LINE = {
  pytest: /^\s*=+ .* (passed|failed|error).* =+\s*$|^\s*=+ short test summary info =+\s*$|^_{5,} .+ _{5,}$|^\s*=+ (FAILURES|ERRORS) =+\s*$|^(FAILED|ERROR) [\w./:\[\]-]+|^XFAIL|^XPASS/,
  jest: /^(Test Suites|Tests|Snapshots|Time):|^\s*FAIL\s/ ,
  gotest: /^ok  |^FAIL|^--- FAIL|^PASS$|^FAIL$|^# |^testing: warning:/,
  cargotest: /^test result:|^failures:$|^---- \S+ stdout ----|^failures:\s*$/,
}
const FAILURE_SECTION = {
  pytest: /^\s*=+ (FAILURES|ERRORS) =+\s*$/,
  jest: /^\s*FAIL\s|✕/,
  gotest: /^--- FAIL:/,
  cargotest: /^failures:\s*$/,
}

function capLines(lines: string[], hash: string, origChars: number): string[] {
  if (lines.length <= CAP_FAILURE_LINES) return lines
  const kept = lines.slice(0, CAP_FAILURE_LINES)
  kept.push(`... +${lines.length - CAP_FAILURE_LINES} more lines (context-thinner:recall:${hash} origChars=${origChars})`)
  return kept
}

// Every formatter output must carry a recall marker SOMEWHERE — inline (cap lines,
// JSON omission) or a short trailer — so the already-formatted guard recognizes it on
// later turns (idempotency) and agents can discover the archived original.
function withTrailer(text: string, hash: string, origChars: number): string {
  if (text.includes("[context-thinner:recall:")) return text
  return `${text}\n[context-thinner:recall:${hash} origChars=${origChars}]`
}

function isFailureOut(out: string, runner: RunnerKey): boolean {
  // "0 failed" in a passing summary must NOT read as failure — only a nonzero count
  // or an explicit FAILED verdict does (v0.2 bug found by own test).
  const tail = out.split("\n").slice(-6).join("\n")
  return FAILURE_SECTION[runner].test(out) || /\b[1-9]\d*\s+failed\b/.test(tail) || /\bFAILED\b/.test(tail)
}

// Generic test-runner compression. Passing runs collapse to their summary lines;
// failing runs keep failure blocks + final counts, capped with disclosure.
export function formatTestRunner(out: string, runner: RunnerKey): FormatterResult | null {
  const lines = out.split("\n")
  const hash = fnv1a32(out)
  const origChars = out.length
  const summary = lines.filter((l) => SUMMARY_LINE[runner].test(l))
  if (summary.length === 0) return null
  if (!isFailureOut(out, runner)) {
    const text = withTrailer(summary.join("\n"), hash, origChars)
    return text.length < origChars ? { text, rememberHash: hash } : null
  }
  const failing = []
  const mid = []
  let inFail = false
  for (const l of lines) {
    if (!inFail && FAILURE_SECTION[runner].test(l)) inFail = true
    if (inFail) failing.push(l)
    else if (SUMMARY_LINE[runner].test(l) || /^(FAILED|ERROR) /.test(l)) mid.push(l)
    else if (PASS_LINE[runner].test(l)) continue // runner's own pass verdict — droppable
    else mid.push(l) // unknown interior line: keep (spoof safety)
  }
  const body = capLines(failing, hash, origChars)
  const text = withTrailer([...mid, ...body].join("\n"), hash, origChars)
  if (text.length >= origChars) return null
  return { text, rememberHash: hash } // something was always dropped → always recoverable
}

// git diff: drop context lines (space-prefixed), keep headers/hunks/changes, cap.
export function formatGitDiff(out: string): FormatterResult | null {
  const lines = out.split("\n")
  if (!lines.some((l) => l.startsWith("diff --git") || l.startsWith("@@"))) return null
  const kept = []
  for (const l of lines) {
    if (l.startsWith(" ") || l === "") continue // context line or blank separator
    kept.push(l)
  }
  if (kept.length === 0) return null
  const hash = fnv1a32(out)
  const origChars = out.length
  const capped = capLines(kept, hash, origChars)
  const text = withTrailer(capped.join("\n"), hash, origChars)
  if (text.length >= origChars) return null
  return { text, rememberHash: hash }
}

// JSON array: tabular mode for homogeneous object arrays (SmartCrusher/GCF idea —
// columns + rows instead of JSON braces), head+tail fallback otherwise. Disclosed + recall.
export function formatJsonArray(out: string): FormatterResult | null {
  const t = out.trim()
  if (!(t.startsWith("[") && t.endsWith("]")) || t.length < 2000) return null
  let arr
  try {
    arr = JSON.parse(t)
  } catch {
    return null
  }
  if (!Array.isArray(arr) || arr.length <= 30) return null
  const hash = fnv1a32(out)
  const objs = arr.filter((x) => x && typeof x === "object" && !Array.isArray(x))
  if (objs.length === arr.length && objs.length > 0) {
    const keySets = new Set(objs.map((o) => Object.keys(o).join(",")))
    if (keySets.size === 1) {
      const cols = Object.keys(objs[0])
      const rows = arr.map((o) => cols.map((c) => JSON.stringify(o[c] ?? null)).join(" | "))
      const keepN = Math.max(8, Math.floor(1600 / Math.max(1, rows[0].length)))
      const text =
        `[${arr.length} rows; columns: ${cols.join(", ")}]\n` +
        rows.slice(0, keepN).join("\n") +
        `\n| ... ${arr.length - keepN} more rows (context-thinner:recall:${hash} origChars=${out.length}) |`
      if (text.length < out.length) return { text, rememberHash: hash }
    }
  }
  const omitted = arr.length - 15
  const shown = [...arr.slice(0, 10), `... ${omitted} more items omitted (context-thinner:recall:${hash}) ...`, ...arr.slice(-5)]
  const text = JSON.stringify(shown, null, out.includes("\n") ? 2 : 0)
  if (text.length >= out.length) return null
  return { text, rememberHash: hash }
}

// Log spam: collapse runs of lines that differ only in digits/timestamps.
export function formatLogSpam(out: string): FormatterResult | null {
  const lines = out.split("\n")
  if (lines.length <= 30) return null
  // A source file is not log spam. Collapsing 900 `export function helperN()` lines into a few
  // survivors plus ×N markers destroyed a plain counting question: asked how many exported
  // functions the file defines, the model answered 3 (the number of survivors) where it answered
  // 898 with the plugin off (2026-12-07). The dispatcher reaches this formatter for any output no
  // other rule claimed, so it has to refuse code itself.
  let code = 0
  for (const l of lines) {
    if (/^\s*(?:export |import |const |let |var |function |def |class |public |private |protected |static |#include|package |using |type |interface |return |if |for |while |switch |case )/.test(l)) code++
  }
  if (code / lines.length > 0.3) return null
  // hex SHAs differ only in digits — split-capture keeps them literal in the norm so
  // distinct revisions never collapse into one "spam" run (own eval caught this)
  const norm = (l: string): string =>
    l
      .split(/(\b[0-9a-f]{7,40}\b)/)
      .map((part, idx) => (idx % 2 === 1 ? part : part.replace(/\d+/g, "#")))
      .join("")
  const kept = []
  let i = 0
  let changed = false
  while (i < lines.length) {
    let j = i
    while (j + 1 < lines.length && norm(lines[j + 1]) === norm(lines[i])) j++
    const run = j - i + 1
    if (run >= 5) {
      kept.push(`${lines[i]}  [context-thinner: ×${run} identical-up-to-numbers]`)
      changed = true
    } else for (let k = i; k <= j; k++) kept.push(lines[k])
    i = j + 1
  }
  if (!changed) return null
  const hash = fnv1a32(out)
  const text = withTrailer(kept.join("\n"), hash, out.length)
  if (text.length >= out.length) return null
  return { text, rememberHash: hash }
}

// git status: the human form is mostly boilerplate — section headers plus one `(use "git
// restore …")` hint per section. Keep the branch and one line per entry with the porcelain
// TWO-COLUMN code (X = index, Y = worktree), so the paths, the kind of change and whether the
// change is staged or only in the worktree all survive. Emitting a bare `M` for both columns
// lost that distinction: asked "how many files are staged", the model counted every entry
// (2026-12-07 A/B, arm B: answered 5 where the tree had 2). Measured 44% on a real repo, which
// is what rtk 1.1.0 gets for the same command; before this, no engine touched status at all.
const STATUS_WORDS: Record<string, string> = {
  "new file": "A",
  modified: "M",
  deleted: "D",
  renamed: "R",
  copied: "C",
  typechange: "T",
  "both modified": "UU",
  "both added": "AA",
  "both deleted": "UD",
  "added by us": "AU",
  "deleted by them": "DU",
  "added by them": "UA",
  "deleted by us": "AD",
}

export function formatGitStatus(out: string): FormatterResult | null {
  const text = out.replace(/\r\n?/g, "\n")
  if (!/^(On branch |HEAD detached |nothing to commit|Changes to be |Changes not staged|Untracked files|Unmerged paths)/m.test(text)) return null
  let branch = ""
  // Grouped by section, in git's own order, under a one-word header: the section IS the fact
  // "staged vs worktree", and a bare two-column code was read wrong by the model in the A/B
  // (asked for the staged count, it answered 3 where 2 were staged, even after the columns
  // were correct). A header costs ~13 bytes once per section and cannot be miscounted.
  const groups = new Map<string, string[]>()
  const seen = new Set<string>()
  const HEADERS: Record<string, string> = {
    "Changes to be committed": "staged",
    "Changes not staged for commit": "worktree",
    "Untracked files": "untracked",
    "Unmerged paths": "unmerged",
    "Ignored files": "ignored",
  }
  const ORDER = ["staged", "worktree", "untracked", "unmerged", "ignored"]
  let group = ""
  let ahead = 0
  let behind = 0
  for (const line of text.split("\n")) {
    const b = /^On branch (\S+)/.exec(line) || /^HEAD detached (?:at|from) (\S+)/.exec(line)
    if (b) {
      branch = b[1]
      group = ""
      continue
    }
    // "Your branch is ahead of 'origin/main' by 3 commits." is a decision-relevant fact (push
    // now?) and the old formatter dropped it on every real repo. Keep the counts, drop the prose.
    const ab = /^Your branch is ahead of '[^']*' by (\d+) comm/.exec(line)
    if (ab) {
      ahead = Number(ab[1])
      continue
    }
    const bb = /^Your branch is behind '[^']*' by (\d+) comm/.exec(line)
    if (bb) {
      behind = Number(bb[1])
      continue
    }
    // git wraps this sentence over two lines, so the header and the counts are read separately.
    const dv = /^Your branch and '.*' have diverged, and have (\d+) and (\d+) different comm/.exec(line)
      || /^and have (\d+) and (\d+) different comm/.exec(line)
    if (dv) {
      ahead = Number(dv[1])
      behind = Number(dv[2])
      continue
    }
    if (/^Your branch and '.*' have diverged,?$/.test(line)) continue
    const h = /^(Changes to be committed|Changes not staged for commit|Untracked files|Unmerged paths|Ignored files):/.exec(line)
    if (h) {
      group = HEADERS[h[1]]
      continue
    }
    if (/^\s*\(use "/.test(line) || line.trim() === "") continue
    if (/^nothing to commit/.test(line)) {
      branch = branch || ""
      groups.set("clean", ["clean"])
      continue
    }
    if (!group) continue
    const m = /^\s+(?:(\S[^:]*?):\s+)?(\S.*)$/.exec(line)
    if (!m) continue
    let code = group === "untracked" ? "??" : group === "ignored" ? "!!" : ""
    if (m[1]) {
      const word = m[1].trim().toLowerCase()
      if (!(word in STATUS_WORDS)) continue // an unknown status word is not something to guess at
      code = STATUS_WORDS[word]
    }
    if (!code) continue // no status word outside the untracked group: do not invent one
    const path = m[2].trim()
    if (!path) continue
    const entry = `${code}${code.length === 2 ? " " : "  "}${path}`
    if (seen.has(entry)) continue
    seen.add(entry)
    const list = groups.get(group) ?? []
    list.push(entry)
    groups.set(group, list)
  }
  const entries: string[] = []
  const cleanOnly = groups.has("clean")
  if (cleanOnly) entries.push("clean")
  for (const g of ORDER) {
    const list = groups.get(g)
    if (!list || list.length === 0) continue
    entries.push(`${g}:`, ...list)
  }
  if (!branch && entries.length === 0) return null
  const track = [ahead > 0 ? `ahead ${ahead}` : "", behind > 0 ? `behind ${behind}` : ""].filter(Boolean).join(" ")
  const lines = [branch ? `* ${branch}${track ? " " + track : ""}` : "", ...entries].filter(Boolean)
  if (lines.length === 0) return null
  const hash = fnv1a32(text)
  // A clean tree has nothing worth recalling: the original says the same fact in more words, so
  // a recall trailer would make the output LONGER than the input. Keep the fact, skip the
  // trailer, and let the "never worse" guard below decide.
  const capped = capLines(lines, hash, text.length)
  const compact = cleanOnly ? lines.join("\n") : withTrailer(capped.join("\n"), hash, text.length)
  if (compact.length >= text.length) return null
  return { text: compact, rememberHash: hash }
}

// Route one tool message to its formatter. cmdHint: {name, args} correlated upstream.
export function formatToolOutput(
  content: string | ContentBlock[] | null | undefined,
  cmdHint?: CmdHint | null,
  opts: FormatterOpts = {},
): FormatterResult | null {
  if (typeof content !== "string") return null
  // Windows CRLF (and lone CR) must go first: every line anchor below is LF-based.
  // Found by our own eval corpus — the same failure class as rtk's Windows issues.
  content = content.replace(/\r\n?/g, "\n")
  if (content.length < 400) return null
  const cmd = cmdHint ? `${cmdHint.name} ${cmdHint.args}` : ""
  for (const [runner, r] of Object.entries(RUNNERS) as Array<[RunnerKey, { cmd: RegExp }]>) {
    if (r.cmd.test(cmd)) return formatTestRunner(content, runner)
  }
  if (/\bgit\b/.test(cmd) && /^diff --git |^index [0-9a-f]+\.\./m.test(content)) return formatGitDiff(content)
  if (/\bgit\b/.test(cmd) && /\bstatus\b/.test(cmd)) {
    const s = formatGitStatus(content)
    if (s) return s
  }
  if (/\b(rg|grep|ripgrep)\b/.test(cmd)) {
    const g = formatGrep(content)
    if (g) return g
  }
  if (/\b(docker|kubectl|oc)\b/.test(cmd) || (content.match(/\|/g) || []).length > 45) {
    const t = formatTable(content)
    if (t) return t
  }
  if (/\b(npm|pnpm|yarn|bun)\b/.test(cmd) && /\b(install|add|update|ci)\b/.test(cmd)) {
    const i2 = formatInstall(content)
    if (i2) return i2
  }
  const byShape = content.includes("FAIL") || content.includes("failed")
  if (byShape) {
    for (const [runner, r] of Object.entries({
      pytest: /^\s*=+ .*=\s*$|_{5,} .+ _{5,}/m,
      cargotest: /^test result:/m,
      gotest: /^--- FAIL:/m,
      jest: /^(Tests|Test Suites):/m,
    }) as Array<[RunnerKey, RegExp]>) {
      if (r.test(content) && (PASS_LINE[runner].test(content) || SUMMARY_LINE[runner].test(content)))
        return formatTestRunner(content, runner)
    }
  }
  if (opts.codeFold === true && (/(read|cat|view|open)/.test(cmd) || /^\s*(def |class |import |from |function |export )/m.test(content))) {
    const c = formatCodeFold(content)
    if (c) return c
  }
  const fmt = formatJsonArray(content) || formatLogSpam(content)
  return fmt
}

// Correlate tool_call_id → {name, args} from the assistant messages of a request.
export function buildCommandMap(messages: ChatMessage[]): Map<string, CmdHint> {
  const map = new Map<string, CmdHint>()
  const put = (id: unknown, name: unknown, input: unknown) => {
    if (!id || typeof id !== "string") return
    const obj = input && typeof input === "object" ? (input as Record<string, unknown>) : null
    const args = obj ? obj.command ?? obj.cmd ?? obj.script ?? "" : ""
    map.set(id, { name: String(name || ""), args: String(args).slice(0, 200) })
  }
  for (const m of messages || []) {
    if (!m) continue
    // OpenAI chat: tool calls live on the message.
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (!tc?.id || !tc.function) continue
        let input: unknown = {}
        try {
          input = JSON.parse(tc.function.arguments || "{}")
        } catch {
          input = {}
        }
        put(tc.id, tc.function.name, input)
      }
    }
    // Anthropic: the tool call is a `tool_use` content block, so a tool_calls-only scan
    // left every hint undefined and every formatter (test runners, git, json, codeFold)
    // silently dead on the block path.
    if (Array.isArray(m.content)) {
      for (const b of m.content) {
        if (!b || b.type !== "tool_use" || !b.id) continue
        put(b.id, b.name, b.input)
      }
    }
  }
  return map
}
