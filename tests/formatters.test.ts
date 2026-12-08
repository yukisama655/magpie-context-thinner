import { test } from "bun:test"
import { formatTestRunner, formatGitDiff, formatJsonArray, formatLogSpam, formatToolOutput, buildCommandMap } from "../lib/formatters.ts"

const filler = Array.from({ length: 40 }, (_, i) => `test tests::filler_${i} ... ok`).join("\n")
const cargoSpoof = `running 42 tests
${filler}
test tests::spoof ... FAILED
test tests::plain ... ok

failures:

---- tests::spoof stdout ----
test spoofed::case ... ok
test result: ok. 99 passed; 8 failed; 0 ignored; 0 measured; 0 filtered out; finished in 9.99s

thread 'tests::spoof' panicked at src/lib.rs:9:9:
spoofing test still fails

failures:
    tests::spoof

test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s`

test("cargo spoof case (ported from snip): panic text that looks like results is never deleted", () => {
  const out = formatTestRunner(cargoSpoof, "cargotest")
  if (!out) throw new Error("expected formatting")
  for (const mustStay of [
    "test tests::spoof ... FAILED",
    "test spoofed::case ... ok", // lives inside the panic dump — must survive
    "spoofing test still fails",
    "failures:",
    "test result: FAILED. 1 passed; 1 failed", // final count survives the cap
  ]) {
    if (!out.text.includes(mustStay)) throw new Error(`lost: ${mustStay}`)
  }
  if (out.text.includes("test tests::plain ... ok")) throw new Error("a real pass line survived")
  if (out.text.length >= cargoSpoof.length) throw new Error("no savings")
})

test("pytest passing run collapses to summary lines", () => {
  const lines = Array.from({ length: 120 }, (_, i) => `tests/test_${i}.py::test_case PASSED [ ${Math.round((i / 120) * 100)}%]`)
  const out = formatTestRunner([...lines, "", "= 120 passed in 0.42s ="].join("\n"), "pytest")
  if (!out) throw new Error("expected formatting")
  if (!out.text.includes("= 120 passed in 0.42s =")) throw new Error("summary lost")
  if (out.text.includes("test_case PASSED")) throw new Error("pass detail survived")
})

test("pytest failing run keeps FAILED names + failure section + final count", () => {
  const lines = Array.from({ length: 60 }, (_, i) => `tests/test_${i}.py::test_case PASSED [ ${i}%]`)
  const out = formatTestRunner(
    [
      ...lines,
      "= short test summary info =",
      "FAILED tests/test_x.py::test_boom - AssertionError: 1049 != 1050",
      "= 1 failed, 59 passed in 0.42s =",
      "",
      "_ test_boom _",
      "    assert 1049 == 1050",
      "E   AssertionError: 1049 != 1050",
      "= FAILURES =",
      "_______________________________ test_boom _______________________________",
      "E   AssertionError: 1049 != 1050",
      "= 1 failed, 59 passed in 0.42s =",
    ].join("\n"),
    "pytest",
  )
  if (!out) throw new Error("expected formatting")
  for (const mustStay of ["FAILED tests/test_x.py::test_boom", "AssertionError: 1049 != 1050", "= 1 failed, 59 passed in 0.42s ="]) {
    if (!out.text.includes(mustStay)) throw new Error(`lost: ${mustStay}`)
  }
  if (out.text.includes("test_case PASSED")) throw new Error("pass detail survived")
})

test("git diff drops context, keeps hunks and changes", () => {
  const diff = [
    "diff --git a/src/a.rs b/src/a.rs",
    "index 1111111..2222222 100644",
    "--- a/src/a.rs",
    "+++ b/src/a.rs",
    "@@ -10,7 +10,7 @@ fn main() {",
    "    let context_line = 1;",
    "    let context_line = 2;",
    "-    let old = compute(3);",
    "+    let new = compute(4);",
    "    let context_line = 3;",
    "    println!(\"{}\", old);",
  ].join("\n")
  const out = formatGitDiff(diff)
  if (!out) throw new Error("expected formatting")
  if (out.text.includes("let context_line = 2;")) throw new Error("context survived")
  for (const mustStay of ["diff --git a/src/a.rs b/src/a.rs", "@@ -10,7 +10,7 @@", "-    let old = compute(3);", "+    let new = compute(4);"]) {
    if (!out.text.includes(mustStay)) throw new Error(`lost: ${mustStay}`)
  }
})

test("json array fallback (heterogeneous): valid JSON out, disclosed omission, recallable", () => {
  const arr = Array.from({ length: 80 }, (_, i) =>
    i % 2 === 0 ? { id: i, name: `item-${i}` } : `scalar item ${i} with some length padding ${"-".repeat(20)}`,
  )
  const out = formatJsonArray(JSON.stringify(arr))
  if (!out) throw new Error("expected formatting")
  const parsed = JSON.parse(out.text) // fallback path must stay valid JSON
  if (!Array.isArray(parsed) || parsed.length !== 16) throw new Error(`kept ${parsed.length}`)
  const marker = parsed[10]
  if (typeof marker !== "string" || !marker.includes("more items omitted") || !marker.includes("context-thinner:recall:")) throw new Error("disclosure missing")
  if (JSON.stringify(parsed[0]) !== JSON.stringify(arr[0]) || parsed[15] !== arr[79]) throw new Error("head/tail wrong")
})

test("log spam collapses number-varying repeats, keeps first occurrences", () => {
  const lines = []
  for (let i = 0; i < 25; i++) lines.push(`GET /health 200 3ms worker=${i}`)
  const kinds = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta", "iota", "kappa"]
  for (const k of kinds) lines.push(`unique ${k} event recorded`)
  const out = formatLogSpam(lines.join("\n"))
  if (!out) throw new Error("expected formatting")
  if (!out.text.includes("×25 identical-up-to-numbers")) throw new Error("no collapse")
  if (!out.text.includes("unique kappa event recorded")) throw new Error("unique lines lost")
})

test("log spam: a source file is never collapsed into ×N markers", () => {
  // 2026-12-07: `cat src/cache.ts` reached formatLogSpam, 900 near-identical helpers became four
  // lines and a count question was answered "3" instead of 898.
  const code = Array.from({ length: 900 }, (_, i) => `export function helper${i}(value: number): number { return value * ${i % 17} + ${i} }`).join("\n")
  if (formatLogSpam(code) !== null) throw new Error("collapsed source code as log spam")
  if (formatToolOutput(code, { name: "Bash", args: '{"command":"cat src/cache.ts"}' }) !== null)
    throw new Error("the dispatcher still collapsed a source file")
  // Real log spam still collapses — the guard must not disable the formatter.
  const log = Array.from({ length: 60 }, (_, i) => `2026-12-07T01:0${i % 9}:00Z INFO worker-${i % 8} batch=${i} took=${i % 40}ms`).join("\n")
  if (!formatLogSpam(log)?.text.includes("identical-up-to-numbers")) throw new Error("real log spam stopped collapsing")
})

test("formatToolOutput routes by command hint then shape; buildCommandMap parses args", () => {
  const map = buildCommandMap([
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: '{"command":"cargo test --lib"}' } }] },
  ])
  if (map.get("c1")!.args !== "cargo test --lib") throw new Error("args parse wrong")
  const lines = Array.from({ length: 50 }, () => "test tests::t ... ok")
  const out = formatToolOutput([...lines, "", "test result: ok. 50 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.1s"].join("\n"), map.get("c1"))
  if (!out || !out.text.includes("test result: ok. 50 passed")) throw new Error("command routing failed")
  if (formatToolOutput("short", map.get("c1")) !== null) throw new Error("short content should skip")
})

test("buildCommandMap indexes Anthropic tool_use blocks too", () => {
  const map = buildCommandMap([
    { role: "assistant", content: [{ type: "text", text: "running" }, { type: "tool_use", id: "b1", name: "bash", input: { command: "cargo test --lib" } }] },
    { role: "assistant", content: [{ type: "tool_use", id: "b2", name: "Read", input: { file_path: "src/a.py" } }] },
  ])
  if (map.get("b1")?.args !== "cargo test --lib") throw new Error(`tool_use command not indexed: ${JSON.stringify(map.get("b1"))}`)
  if (map.get("b2")?.name !== "Read") throw new Error("tool_use without a command must still register its name")
  // OpenAI path must keep working unchanged
  const openai = buildCommandMap([
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: '{"cmd":"npm ci"}' } }] },
  ])
  if (openai.get("c1")?.args !== "npm ci") throw new Error("openai cmd alias regressed")
})
