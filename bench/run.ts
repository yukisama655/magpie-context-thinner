// Benchmark: how much the pipeline saves on a realistic corpus, and what it costs in CPU.
//
// It is also a guard: the invariants at the end fail the run, so a change that saves more bytes
// by corrupting content, or that doubles latency, cannot land silently.
//
//   bun run bench
//
// Measurement rule: every row compares TEXT bytes before and after, never a JSON re-serialisation
// of the surrounding envelope. An earlier version of this file compared JSON.stringify(messages)
// against the raw corpus and reported negative savings that were purely measurement overhead.
//
// Budgets are loose on purpose (2-3x the measured value on this machine): they catch a
// regression, they do not brag.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { transformMessages, fnv1a32 } from "../lib/engines.ts"
import { transformBody } from "../lib/body.ts"
import { formatToolOutput, buildCommandMap } from "../lib/formatters.ts"

const FIXTURES = join(import.meta.dir, "..", "eval", "fixtures")
const OUT_JSON = join(import.meta.dir, "last-run.json")
const RUNS = 15
const BUDGET_ALL_MS = 60
const BUDGET_ONE_MS = 25

const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf8")
const toolFixtures = readdirSync(FIXTURES).filter((n) => /\.(txt|json|log)$/.test(n)).sort()

// Three corpora, because the engines target different payloads. One mixed blob would let a
// code-heavy body hide the fact that the prose engines never fire.
const proseCorpus = Array.from({ length: 260 }, (_, i) =>
  `Note ${i}: the gateway   listens on the port     and restarts within minutes after the daemon is installed. ` +
  `Minh drove through the mountains with several friends and a borrowed tent last summer, and the weather held.   `,
).join("\n")
const toolCorpus = toolFixtures.map((n) => fixture(n)).join("\n")
const dedupBlock = "line of tool output that the agent will see twice in one conversation\n".repeat(200)
const dedupCorpus = dedupBlock + "\n--- second copy ---\n" + dedupBlock
const fullCorpus = proseCorpus + "\n" + toolCorpus + "\n" + dedupCorpus

const query = "why did the pytest run fail on the checkout test"
const ALWAYS_OFF = { staleReads: false, toolsPrune: false, purgeErrors: false, codeFold: false, fuzzyDedup: false, terseOutput: false, llmlingua: false, microSkills: false, structuralAssert: false, volatileReport: false }
const bytes = (s: string) => Buffer.byteLength(s)

const time = <T,>(fn: () => T, runs = RUNS): { median: number; p95: number; value: T } => {
  const samples: number[] = []
  let value!: T
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now()
    value = fn()
    samples.push(performance.now() - t0)
  }
  samples.sort((a, b) => a - b)
  return { median: samples[Math.floor(samples.length / 2)], p95: samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))], value }
}

const row = (name: string, inText: string, outText: string, median: number, p95: number) => ({
  engine: name,
  inBytes: bytes(inText),
  outBytes: bytes(outText),
  saved: inText.length === 0 ? 0 : Number((1 - bytes(outText) / bytes(inText)).toFixed(4)),
  medianMs: Number(median.toFixed(2)),
  p95Ms: Number(p95.toFixed(2)),
})

const rows: Array<Record<string, unknown>> = []
const failures: string[] = []

// --- lite: whitespace only, on prose
{
  const m = [{ role: "user", content: proseCorpus }] as any
  const r = time(() => { const x = [{ role: "user", content: proseCorpus }] as any; transformMessages(x, { engines: { ...ALWAYS_OFF, dedup: false, lite: true, truncate: false, formatters: false, relevance: false } } as any); return { out: x[0].content as string } })
  rows.push(row("lite (prose)", proseCorpus, r.value.out, r.median, r.p95))
  void m
  if (r.median > BUDGET_ONE_MS) failures.push(`lite: ${r.median.toFixed(1)} ms over budget`)
}

// --- relevance: prose against a query that matches half of it
{
  const r = time(() => {
    const x = [{ role: "user", content: "context" }, { role: "user", content: proseCorpus }] as any
    transformMessages(x, { engines: { ...ALWAYS_OFF, dedup: false, lite: false, truncate: false, formatters: false, relevance: true }, query, relevanceMinChars: 400, minRelevanceSavings: 0.3 } as any)
    return { out: x[1].content as string }
  })
  rows.push(row("relevance (prose)", proseCorpus, r.value.out, r.median, r.p95))
  if (r.median > BUDGET_ONE_MS) failures.push(`relevance: ${r.median.toFixed(1)} ms over budget`)
}

// --- truncate: a long ELIGIBLE prose payload. Tool/code output is classified ineligible on
// purpose (losing a stack trace is worse than saving tokens), so measuring truncate on it
// would report a truthful 0% and hide the engine.
{
  // Digit-free prose: the fidelity gate rejects a truncation that drops numbers (that is the
  // point of the gate), so a number-dense corpus would truthfully report "never fires".
  const longProse = Array.from({ length: 400 }, () =>
    "the quick brown fox jumps over the lazy dog while the team reviews the change and waits for the build to finish",
  ).join(" ")
  const r = time(() => {
    const x = [{ role: "user", content: longProse }] as any
    transformMessages(x, { engines: { ...ALWAYS_OFF, dedup: false, lite: false, truncate: true, formatters: false, relevance: false }, maxChars: 4000 } as any)
    return { out: x[0].content as string }
  })
  rows.push(row("truncate (long prose)", longProse, r.value.out, r.median, r.p95))
  if (r.median > BUDGET_ONE_MS) failures.push(`truncate: ${r.median.toFixed(1)} ms over budget`)
}

// --- dedup: the same 60 KB payload twice in one conversation
{
  const r = time(() => {
    const x = [{ role: "user", content: dedupBlock }, { role: "assistant", content: "ok" }, { role: "user", content: dedupBlock }] as any
    transformMessages(x, { engines: { ...ALWAYS_OFF, dedup: true, lite: false, truncate: false, formatters: false, relevance: false }, minDupLen: 120 } as any)
    return { out: String(x[0].content) + String(x[1].content) + String(x[2].content) }
  })
  rows.push(row("dedup (2 copies)", dedupCorpus, r.value.out, r.median, r.p95))
  if (r.median > BUDGET_ONE_MS) failures.push(`dedup: ${r.median.toFixed(1)} ms over budget`)
}

// --- formatters: the tool-output corpus with a pytest hint
{
  const cmdMap = buildCommandMap([{ role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "Bash", arguments: JSON.stringify({ command: "pytest -q" }) } }] }] as any)
  const r = time(() => {
    const x = [
      { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "Bash", arguments: JSON.stringify({ command: "pytest -q" }) } }] },
      { role: "tool", tool_call_id: "c1", content: toolCorpus },
    ] as any
    transformMessages(x, { engines: { ...ALWAYS_OFF, dedup: false, lite: false, truncate: false, formatters: true, relevance: false }, formatter: (msg: any, hint: any) => formatToolOutput(msg.content, hint, () => {}), cmdMap } as any)
    return { out: String(x[1].content) }
  })
  rows.push(row("formatters (tool output)", toolCorpus, r.value.out, r.median, r.p95))
  if (r.median > BUDGET_ONE_MS) failures.push(`formatters: ${r.median.toFixed(1)} ms over budget`)
}

// --- git status: the command rtk compresses best and context-thinner used to leave untouched.
const statusCorpus = (() => {
  const lines = ["On branch master", "Changes to be committed:", '  (use "git restore --staged <file>..." to unstage)']
  for (let i = 0; i < 8; i++) lines.push(`\tnew file:   src/mod${i % 5}/file${i}.ts`)
  lines.push("", "Changes not staged for commit:", '  (use "git add <file>..." to update what will be committed)')
  for (let i = 0; i < 12; i++) lines.push(`\tmodified:   src/mod${i % 5}/file${i + 10}.ts`)
  lines.push("", "Untracked files:", '  (use "git add <file>..." to include in what will be committed)')
  for (let i = 0; i < 14; i++) lines.push(`\tsrc/mod${i % 5}/file${i + 30}.ts`)
  return lines.join("\n") + "\n"
})()
{
  const r = time(() => {
    const out = formatToolOutput(statusCorpus, { name: "Bash", args: JSON.stringify({ command: "git status" }) }, {})
    return { out: out ? out.text : statusCorpus }
  })
  rows.push(row("git status", statusCorpus, r.value.out, r.median, r.p95))
  if (r.median > BUDGET_ONE_MS) failures.push(`git status: ${r.median.toFixed(1)} ms over budget`)
  // Fidelity: every path in, every path out.
  const paths = statusCorpus.match(/src\/mod\d\/file\d+\.ts/g) || []
  for (const p of paths) if (!r.value.out.includes(p)) failures.push(`git status: dropped path ${p}`)
}

// --- whole pipeline, both walkers
const allEngines = { ...ALWAYS_OFF, dedup: true, lite: true, truncate: true, formatters: true, relevance: true }
{
  // A body that gives every engine something to do: a hinted tool result (formatters), the same
  // result twice (dedup), and a prose block (lite/relevance/truncate).
  const cmdMap = buildCommandMap([{ role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "Bash", arguments: JSON.stringify({ command: "pytest -q" }) } }] }] as any)
  const build = () => [
    { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "Bash", arguments: JSON.stringify({ command: "pytest -q" }) } }] },
    { role: "tool", tool_call_id: "c1", content: toolCorpus },
    { role: "user", content: proseCorpus },
    { role: "tool", tool_call_id: "c1", content: toolCorpus },
  ] as any
  const inText = build().map((m: any) => String(m.content)).join("")
  const r = time(() => {
    const x = build()
    transformMessages(x, { engines: allEngines, query, relevanceMinChars: 400, maxChars: 4000, formatter: (msg: any, hint: any) => formatToolOutput(msg.content, hint, () => {}), cmdMap } as any)
    return { out: x.map((m: any) => String(m.content)).join("") }
  })
  rows.push(row("all (string path)", inText, r.value.out, r.median, r.p95))
  if (r.median > BUDGET_ALL_MS) failures.push(`pipeline: ${r.median.toFixed(1)} ms over budget ${BUDGET_ALL_MS} ms`)
}
{
  // Same ingredients as the string row, in block form: a repeated paragraph (dedup), padded
  // prose (lite), and a hinted tool_result (formatters).
  const cmdMap = buildCommandMap([{ role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "Bash", arguments: JSON.stringify({ command: "pytest -q" }) } }] }] as any)
  const repeated = "the deployment note stays identical across every copy of this paragraph so the dedup engine can collapse it ".repeat(3)
  const build = () => {
    const msgs: any[] = [
      { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "pytest -q" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: [{ type: "text", text: toolCorpus }] }] },
    ]
    for (let i = 0; i < 198; i++) {
      msgs.push({
        role: i % 2 === 0 ? "user" : "assistant",
        content: [{ type: "text", text: i % 3 === 0 ? repeated : `the build   log line adds    some padded prose about the failing test and the review` }],
      })
    }
    return msgs
  }
  const inText = JSON.stringify(build())
  const r = time(() => {
    const body: any = { model: "bench", messages: build() }
    transformBody(body, { engines: allEngines, query, relevanceMinChars: 400, maxChars: 4000, formatter: (msg: any, hint: any) => formatToolOutput(msg.content, hint, () => {}), cmdMap } as any)
    return { out: JSON.stringify(body.messages) }
  })
  rows.push(row("all (block path, 200 msgs)", inText, r.value.out, r.median, r.p95))
  if (r.median > BUDGET_ALL_MS) failures.push(`block pipeline: ${r.median.toFixed(1)} ms over budget ${BUDGET_ALL_MS} ms`)
}

// ---- Invariants: a saving that breaks one of these is not a saving.
// 1. Idempotency.
{
  const once = [{ role: "user", content: fullCorpus }] as any
  transformMessages(once, { engines: allEngines, query, relevanceMinChars: 400, maxChars: 4000 } as any)
  const pass1 = String(once[0].content)
  const twice = [{ role: "user", content: pass1 }] as any
  transformMessages(twice, { engines: allEngines, query, relevanceMinChars: 400, maxChars: 4000 } as any)
  if (String(twice[0].content) !== pass1) failures.push("idempotency: a second pass changed the payload again")
}
// 2. Cache stability: an older message must not depend on the current query (audit A1).
{
  const older = Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? "The gateway listens on the port and restarts within minutes after the daemon is installed." : "Minh drove through the mountains with several friends and a borrowed tent last summer.")).join(" ")
  const stable = (q: string) => {
    const m = [{ role: "user", content: older }, { role: "assistant", content: "ok" }, { role: "user", content: "next" }] as any
    transformMessages(m, { engines: { ...ALWAYS_OFF, dedup: false, lite: false, truncate: false, formatters: false, relevance: true }, query: q, relevanceMinChars: 400 } as any)
    return String(m[0].content)
  }
  if (stable("deploy the gateway and the daemon") !== stable("travelled with friends and a tent")) failures.push("cache stability: an older message changed when the query changed")
}
// 3. Fidelity: nothing may be emitted that loses a URL, a SHA, a path or a number.
{
  const guardText = "Deploy https://example.com/run to commit 9f2c1a7b3d4e5f60 in /srv/app and expect 4200 records. " + "padding sentence here. ".repeat(80)
  const m = [{ role: "user", content: guardText }] as any
  transformMessages(m, { engines: { ...ALWAYS_OFF, dedup: false, lite: true, truncate: true, formatters: false, relevance: true }, query: "unrelated question about cooking pasta", maxChars: 500 } as any)
  for (const critical of ["https://example.com/run", "9f2c1a7b3d4e5f60", "/srv/app", "4200"]) {
    if (!String(m[0].content).includes(critical)) failures.push(`fidelity: ${critical} disappeared`)
  }
}
// 4. Dedup marker is content-addressed.
{
  const dup = "D".repeat(200)
  const m = [{ role: "user", content: dup }, { role: "assistant", content: "a" }, { role: "user", content: dup }] as any
  transformMessages(m, { engines: { ...ALWAYS_OFF, dedup: true } } as any)
  if (!String(m[2].content).includes(fnv1a32(dup).slice(0, 8))) failures.push("marker: dedup marker is not content-addressed")
}

// ---- Report
const width = 26
console.log(`runs: ${RUNS} each | prose ${(bytes(proseCorpus) / 1024).toFixed(1)} KB, tool ${(bytes(toolCorpus) / 1024).toFixed(1)} KB, full ${(bytes(fullCorpus) / 1024).toFixed(1)} KB\n`)
console.log("engine".padEnd(width) + "in KB".padStart(9) + "out KB".padStart(9) + "saved%".padStart(9) + "p50 ms".padStart(9) + "p95 ms".padStart(9))
for (const r of rows) {
  console.log(
    String(r.engine).padEnd(width) +
      ((r.inBytes as number) / 1024).toFixed(1).padStart(9) +
      ((r.outBytes as number) / 1024).toFixed(1).padStart(9) +
      ((r.saved as number) * 100).toFixed(1).padStart(9) +
      (r.medianMs as number).toFixed(2).padStart(9) +
      (r.p95Ms as number).toFixed(2).padStart(9),
  )
}

mkdirSync(import.meta.dir, { recursive: true })
writeFileSync(OUT_JSON, JSON.stringify({ at: new Date().toISOString(), runs: RUNS, budgets: { allMs: BUDGET_ALL_MS, oneMs: BUDGET_ONE_MS }, rows, failures }, null, 2) + "\n")

if (failures.length > 0) {
  console.log("\nFAIL")
  for (const f of failures) console.log("  - " + f)
  process.exit(1)
}
console.log(`\nOK — ${rows.length} rows, 4 invariants, budgets ${BUDGET_ALL_MS}/${BUDGET_ONE_MS} ms respected`)
