// Offline eval corpus — snip/TokenEconomizer discipline: every fixture carries
// mechanical invariants (what MUST survive), plus ratio, idempotency, never-worse.
// No model calls, no network. `bun run eval` — exit 1 on any failure.
import { readFileSync, readdirSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { formatToolOutput, buildCommandMap } from "../lib/formatters.ts"
import { transformMessages, estimateTokens, fidelityCheck } from "../lib/engines.ts"

const HERE = dirname(fileURLToPath(import.meta.url))
const FIX = join(HERE, "fixtures")

// hints: which command hint to correlate per fixture (as hooks would)
const HINTS: Record<string, { name: string; args: string }> = {
  "pytest-pass.txt": { name: "bash", args: "python -m pytest -v" },
  "pytest-fail.txt": { name: "bash", args: "python -m pytest -v" },
  "cargo-spoof.txt": { name: "bash", args: "cargo test" },
  "git-diff.txt": { name: "bash", args: "git diff HEAD~1" },
  "json-array.json": { name: "http", args: "" },
  "log-spam.log": { name: "bash", args: "sh deploy.sh" },
  "prose-long.txt": { name: "read", args: '{"path":"notes/plan.txt"}' },
  "code-python.txt": { name: "read", args: '{"file_path":"service.py"}' },
  "grep-output.txt": { name: "bash", args: "rg pattern src/" },
  "install-output.txt": { name: "bash", args: "npm install" },
}

// invariants: substrings that MUST survive in the formatted output
const INVARIANTS: Record<string, string[]> = {
  "pytest-pass.txt": ["= 120 passed in 0.42s ="],
  "pytest-fail.txt": [
    "FAILED tests/test_x.py::test_boom",
    "AssertionError: 1049 != 1050",
    "tests/test_x.py:42: AssertionError",
    "= 1 failed, 59 passed in 0.42s =",
  ],
  "cargo-spoof.txt": [
    "test tests::spoof ... FAILED",
    "test spoofed::case ... ok", // the spoof: interior result-lookalike must survive
    "spoofing test still fails",
    "test result: FAILED. 1 passed; 1 failed",
  ],
  "git-diff.txt": ["diff --git a/src/a.rs b/src/a.rs", "-    let old_39 = compute(39);", "+    let new_39 = compute(40);"],
  "json-array.json": ["columns: id, name, endpoint, rev, payload", "https://api.example.com/v2/items/0", "more rows (context-thinner:recall:"],
  "log-spam.log": ["deploy event alpha rev db4de3c0000", "deploy event alpha rev db4de3c0007", "identical-up-to-numbers"],
  "prose-long.txt": [],
  "code-python.txt": ["import os", "def handler_0(self, event):", "code folded:"],
  "grep-output.txt": ["src/mod0.ts: 10 matches", "match lines shown]"],
  "install-output.txt": ["npm warn deprecated left-pad@1.0.0", "progress/noise lines removed"],
}

const results = []
let failures = 0

for (const name of readdirSync(FIX).sort()) {
  const raw = readFileSync(join(FIX, name), "utf8")
  const msgs = [
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: HINTS[name].name, arguments: JSON.stringify({ command: HINTS[name].args }) } }] },
    { role: "tool", tool_call_id: "c1", content: raw },
  ]
  const cmdMap = buildCommandMap(msgs)
  const remember = []
  const out = transformMessages(msgs, {
    maxChars: 4000,
    formatter: (m) => formatToolOutput(m.content, m.tool_call_id ? cmdMap.get(m.tool_call_id) : null, { codeFold: true }),
    remember: (h, t) => remember.push([h, t]),
  })
  const fmt = out.messages[1].content as string
  const inTok = estimateTokens(raw)
  const outTok = estimateTokens(fmt)
  const ratio = 1 - outTok / inTok

  const checks = []
  for (const s of INVARIANTS[name] || []) checks.push([`survives: ${s.slice(0, 48)}`, fmt.includes(s)])
  // recallability: any disclosed loss ⇒ original archived
  if (fmt !== raw) checks.push(["original archived for recall", remember.length >= 1])
  // generic fidelity gate applies to PROSE transforms only — formatter outputs are
  // marker+store-backed by contract (their semantic check is the invariant list above)
  if (fmt !== raw && out.stats.fmtCount === 0) checks.push(["fidelity gate", fidelityCheck(raw, fmt).passed])
  // idempotency: formatting the formatted output changes nothing
  const second = transformMessages(
    [{ role: "tool", tool_call_id: "c1", content: fmt }],
    { maxChars: 4000, formatter: (m) => formatToolOutput(m.content, cmdMap.get("c1")), remember: () => {} },
  )
  checks.push(["idempotent (second pass no-op)", second.messages[0].content === fmt])
  // never-worse
  checks.push(["never-worse (outTok <= inTok)", outTok <= inTok])

  const ok = checks.every(([, pass]) => pass)
  if (!ok) failures++
  results.push({ name, inTok, outTok, ratio: (ratio * 100).toFixed(1) + "%", ok })
  console.log(`\n${name}  ${inTok} → ${outTok} tok  (${(ratio * 100).toFixed(1)}% saved)  ${ok ? "PASS" : "FAIL"}`)
  for (const [label, pass] of checks) if (!pass) console.log(`   ✗ ${label}`)
}

console.log(`\n=== ${results.length} fixtures, ${failures} failing checks ===`)
if (failures > 0) process.exit(1)
