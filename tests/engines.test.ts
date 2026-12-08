import { test } from "bun:test"
import {
  classify,
  liteProse,
  truncateProse,
  fidelityCheck,
  neverWorse,
  transformMessages,
  estimateTokens,
  fnv1a32,
  _internal,
} from "../lib/engines.ts"
import { buildCommandMap, formatToolOutput } from "../lib/formatters.ts"
import { _internal as hooksInternal } from "../hooks.ts"
const parseOptions = hooksInternal.parseOptions

test("classify: prose eligible, dangerous shapes protected (v2 incl. code-shape)", () => {
  const prose = "The build finished after a long while and tests look fine now."
  for (const [s, why] of [
    ['{"a":1,"b":2,"c":3}', "json"],
    ["look:\n```\ncode here\n```", "code-fence"],
    ["Traceback (most recent call last):\n  File x", "error-like"],
    ["", "non-string-or-empty"],
    [null, "non-string-or-empty"],
    ["import os\nimport sys\ndef main():\nimport json\nfrom typing import Any\nclass A:\nimport re\n    pass\n", "code-shape"],
  ]) {
    const r = classify(s)
    if (r.eligible) throw new Error(`expected ineligible for ${why}: ${JSON.stringify(r)}`)
  }
  if (!classify(prose).eligible) throw new Error("prose should be eligible")
  // leanctx calibration: ≥1 key per 1000 chars, min 200 chars → structured
  const structured = ("lorem ipsum dolor sit amet consectetur adipiscing elit sed do. ").repeat(4) + '"alpha":1 "beta":2 "gamma":3'
  if (classify(structured).eligible) throw new Error("structured below 1/kchar should be protected")
})

test("fnv1a32: deterministic and discriminating", () => {
  if (fnv1a32("abc") !== fnv1a32("abc")) throw new Error("not deterministic")
  if (fnv1a32("abc") === fnv1a32("abd")) throw new Error("collision on trivial pair")
})

test("liteProse collapses whitespace only", () => {
  const out = liteProse("a   b\t\t\tc\n\n\n\nd   \n e")
  if (out.text !== "a b c\n\nd\n e") throw new Error(`got ${JSON.stringify(out.text)}`)
})

test("truncateProse: short untouched, long gets marker (remember moved to transform)", () => {
  if (truncateProse("just a line", 100) !== null) throw new Error("short must be null")
  const body = "word ".repeat(60)
  const tr = truncateProse(body, 120)!
  if (!tr.text.startsWith(body.slice(0, Math.floor(120 * 0.6)))) throw new Error("head missing")
  if (!tr.text.endsWith(body.slice(-Math.floor(120 * 0.25)))) throw new Error("tail missing")
  if (!tr.text.includes(`[context-thinner:recall:${tr.hash} origChars=${body.length}]`)) throw new Error("marker missing")
})

test("fidelity v2: critical kinds 100%, soft kinds ratio, verifier fail-open shape", () => {
  const orig = "see https://example.com/x rev db4de3c3cafe and API_KEY=secret123 under /var/log/app and 12.5 units, version v2.1.0, value CONST_CASE_HERE"
  if (!fidelityCheck(orig, orig.slice(0, 100) + " ... " + orig.slice(-40)).passed) throw new Error("kept tokens should pass")
  const dropUrl = fidelityCheck(orig, orig.replace("https://example.com/x", "[link]"))
  if (dropUrl.passed || dropUrl.failedInvariant !== "url") throw new Error(`url: ${JSON.stringify(dropUrl)}`)
  const dropSha = fidelityCheck(orig, orig.replace("db4de3c3cafe", "zzzz"))
  if (dropSha.passed || dropSha.failedInvariant !== "sha_hex") throw new Error(`sha: ${JSON.stringify(dropSha)}`)
  const dropEnv = fidelityCheck(orig, orig.replace("API_KEY=secret123", "REDACTED"))
  if (dropEnv.passed || dropEnv.failedInvariant !== "env_var") throw new Error(`env: ${JSON.stringify(dropEnv)}`)
  const half = orig.split(", ")
  const halfGone = fidelityCheck(orig, [half[0], half[3], half[4], half[5]].join(", "))
  if (halfGone.passed) throw new Error("dropping 12.5 + /var/log/app must fail (number + path)")
})

test("neverWorse: longer filtered loses", () => {
  const orig = "compact original text"
  if (neverWorse(orig, orig + " " + orig) !== orig) throw new Error("never-worse violated")
  if (neverWorse(orig, "short") !== "short") throw new Error("legit compression blocked")
})

test("transformMessages: dedup exact repeats, explicit protectNewest, skip system", () => {
  const longTool = "x".repeat(150)
  const msgs = [
    { role: "system", content: "system policy ".repeat(12) },
    { role: "tool", content: longTool },
    { role: "tool", content: longTool },
    { role: "user", content: longTool },
  ]
  const { messages, stats } = transformMessages(msgs, { protectNewest: 1, minDupLen: 120 })
  if (stats.dedupCount !== 1) throw new Error(`dedupCount=${stats.dedupCount}`)
  // Content-addressed since the 2026-12-08 audit: a position moves, a content hash does not.
  const expectedMarker = `[context-thinner:dup:of ${_internal.fnv1a32(longTool).slice(0, 8)}]`
  if (messages[2].content !== expectedMarker) throw new Error(`marker: ${messages[2].content}`)
  if (messages[3].content !== longTool) throw new Error("newest touched despite protectNewest=1")
  if ((messages[0].content as string).indexOf("context-thinner") !== -1) throw new Error("system touched")
})

test("transformMessages v0.2 default: protectNewest=0 — first send IS the live zone", () => {
  const msgs = [
    { role: "user", content: "question" },
    { role: "tool", content: "y".repeat(5000) },
    { role: "user", content: "z".repeat(5000) },
  ]
  const { messages, stats } = transformMessages(msgs, { maxChars: 500 })
  if (stats.truncCount !== 2) throw new Error(`live-zone should truncate both, got ${stats.truncCount}`)
  if (!(messages[2].content as string).includes("[context-thinner:recall:")) throw new Error("newest not truncated (protectNewest must default 0)")
})

test("transformMessages: frozenMap substitutes stored transformed bytes verbatim", () => {
  const long = "q".repeat(5000)
  const msgs = [
    { role: "user", content: "q1" },
    { role: "tool", content: long }, // client resends the ORIGINAL on later turns
    { role: "user", content: "q2" },
  ]
  const stored = "[context-thinner:recall:deadbeef origChars=5000] head+tail"
  const frozenMap = new Map([[fnv1a32("tool\u0000" + long), stored]])
  const { messages, stats, fresh } = transformMessages(msgs, { maxChars: 500, frozenMap })
  if (messages[1].content !== stored) throw new Error("stored transformed text not substituted")
  if (stats.frozenCount !== 1) throw new Error(`frozenCount=${stats.frozenCount}`)
  // the restored message is not re-frozen, and the two unchanged ones have nothing to
  // freeze — identity entries can never be substituted, they only evict live ones.
  if (fresh.length !== 0) throw new Error(`only real transforms are fresh, got ${fresh.length}`)
})

test("transformMessages: a frozen entry LONGER than the original is charged, not clamped", () => {
  const orig = "tiny original"
  const bloated = "x".repeat(4000) // a bad/stale entry: substitution makes the request bigger
  const msgs = [{ role: "tool", content: orig }]
  const { messages, stats } = transformMessages(msgs, { maxChars: 100000, frozenMap: new Map([[fnv1a32("tool\u0000" + orig), bloated]]) })
  if (messages[0].content !== bloated) throw new Error("stored text not substituted")
  if (stats.restoredSavedTok !== 0) throw new Error(`a regression counted as savings: ${stats.restoredSavedTok}`)
  if (!(stats.compressionForegoneTok > 0)) throw new Error(`foregone=${stats.compressionForegoneTok}`)
})

test("transformMessages: formatter applies to tool result, remember after gates", async () => {
  const { buildCommandMap, formatToolOutput } = await import("../lib/formatters.ts")
  const passLine = "test tests::t1 ... ok"
  const summary = "test result: ok. 200 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 1.00s"
  const cargoOut = ["running 200 tests", ...Array.from({ length: 200 }, () => passLine), "", summary].join("\n")
  const remember = []
  const msgs = [
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: '{"command":"cargo test"}' } }] },
    { role: "tool", tool_call_id: "c1", content: cargoOut },
    { role: "user", content: "result?" },
  ]
  const cmdMap = buildCommandMap(msgs)
  const { messages, stats } = transformMessages(msgs, {
    remember: (h, t) => remember.push([h, t]),
    formatter: (m) => formatToolOutput(m.content, m.tool_call_id ? cmdMap.get(m.tool_call_id) : null),
  })
  if (stats.fmtCount !== 1) throw new Error(`fmtCount=${stats.fmtCount}`)
  if (!(messages[1].content as string).startsWith(summary)) throw new Error(`formatter output wrong: ${(messages[1].content as string).slice(0, 80)}`)
  if (remember.length !== 1) throw new Error(`remember calls=${remember.length}`)
})

test("estimateTokens: bytes/4 ceiling", () => {
  if (estimateTokens("abcd") !== 1 || estimateTokens("abcde") !== 2) throw new Error("estimate off")
})

test("parseOptions: default off; protectNewest defaults 0 (live-zone); clamps", () => {
  const d = parseOptions(undefined)
  if (d.enabled !== false) throw new Error("must default off")
  if (d.protectNewest !== 0) throw new Error("protectNewest must default 0 for cache economics")
  if (d.maxChars !== 4000 || d.minDupLen !== 120) throw new Error("defaults off-spec")
  if (parseOptions({}).engines.formatters !== true) throw new Error("formatters sub-default")
  const c = parseOptions({ enabled: true, maxChars: 1, minDupLen: 5, protectNewest: -2 })
  if (c.maxChars !== 4000 || c.minDupLen !== 120 || c.protectNewest !== 0) throw new Error("clamps wrong")
})

test("parseOptions: a flat engine flag is read, not silently discarded", () => {
  // 2026-12-07: `{"enabled": true, "truncate": false}` looked applied but every key warned and
  // the defaults ran, so an A/B labelled "strict" was actually the lossy default set.
  const flatOff = parseOptions({ enabled: true, truncate: false, dedup: false } as never)
  if (flatOff.engines.truncate !== false || flatOff.engines.dedup !== false) throw new Error("flat flags ignored")
  if (flatOff.warnings.length !== 0) throw new Error(`flat engine flags warned: ${flatOff.warnings.join("; ")}`)
  // The nested object still wins on a conflict.
  const both = parseOptions({ enabled: true, lite: false, engines: { lite: true } } as never)
  if (both.engines.lite !== true) throw new Error("nested engines must win over flat flags")
  // A genuinely unknown key is still reported.
  if (parseOptions({ enabled: true, nonsense: 1 } as never).warnings.length !== 1) throw new Error("unknown key not warned")
})

test("_internal markers stable", () => {
  if (_internal.DUP_MARKER("abcdef1234") !== "[context-thinner:dup:of abcdef12]") throw new Error("marker drift")
})

// purgeAfterTurns and minRelevanceSavings had engine-level defaults but no config surface:
// purgeAfterTurns was silently dropped by parseOptions even though package.json shipped it,
// and minRelevanceSavings could not be set through the hook at all.
test("parseOptions: purgeAfterTurns and minRelevanceSavings are configurable and clamped", () => {
  const d = parseOptions({ enabled: true })
  if (d.purgeAfterTurns !== 4) throw new Error(`purgeAfterTurns default ${d.purgeAfterTurns}`)
  if (d.minRelevanceSavings !== 0.3) throw new Error(`minRelevanceSavings default ${d.minRelevanceSavings}`)

  const set = parseOptions({ enabled: true, purgeAfterTurns: 9, minRelevanceSavings: 0.75 })
  if (set.purgeAfterTurns !== 9) throw new Error(`purgeAfterTurns not honoured: ${set.purgeAfterTurns}`)
  if (set.minRelevanceSavings !== 0.75) throw new Error(`minRelevanceSavings not honoured: ${set.minRelevanceSavings}`)

  // purgeAfterTurns < 1 would make the cutoff >= messages.length (purge nothing, or everything)
  const badPurge = parseOptions({ enabled: true, purgeAfterTurns: 0 })
  if (badPurge.purgeAfterTurns !== 4) throw new Error(`purgeAfterTurns=0 not clamped: ${badPurge.purgeAfterTurns}`)
  // minRelevanceSavings outside [0,1] is not a ratio
  if (parseOptions({ enabled: true, minRelevanceSavings: 1.5 }).minRelevanceSavings !== 0.3) throw new Error("ratio > 1 not clamped")
  if (parseOptions({ enabled: true, minRelevanceSavings: -1 }).minRelevanceSavings !== 0.3) throw new Error("negative ratio not clamped")
  // 0 is a legitimate value (keep everything the filter can drop) — must not be treated as unset
  if (parseOptions({ enabled: true, minRelevanceSavings: 0 }).minRelevanceSavings !== 0) throw new Error("0 ratio rejected")
})

// The string path checked `m.content.length > maxChars` but not the truncate flag, so
// `engines: { truncate: false }` truncated anyway — the flag only worked on the block path.
test("transformMessages: truncate:false is a real passthrough on the string path", () => {
  const mk = () => [
    { role: "user", content: "go" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "Bash", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: "x".repeat(5000) },
  ]
  const off = { maxChars: 4000, engines: { dedup: false, lite: false, truncate: false, formatters: false, relevance: false } }
  const raw = JSON.stringify(mk())
  const r = transformMessages(mk() as never, off as never)
  if (JSON.stringify(r.messages) !== raw) throw new Error("engines off still rewrote the body")
  if (r.stats.truncCount !== 0) throw new Error(`truncCount=${r.stats.truncCount} with truncate off`)

  // and the flag is not a no-op: truncate on still truncates
  const on = transformMessages(mk() as never, { maxChars: 4000 } as never)
  if (on.stats.truncCount !== 1) throw new Error(`truncate on did not fire: ${on.stats.truncCount}`)
})

// Same class of bug as truncate:false — hooks.ts only builds the formatter closure when the
// flag is on, but the walker is called directly (eval, tests, embedders) and formatted
// regardless, so `formatters: false` did not disable them on that path.
test("transformMessages: formatters:false disables the formatter closure", () => {
  const mk = () => [
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "Bash", arguments: JSON.stringify({ command: "curl -s https://api.example.com/v2/items" }) } }] },
    { role: "tool", tool_call_id: "c1", content: JSON.stringify(Array.from({ length: 120 }, (_, i) => ({ id: i, endpoint: `https://api.example.com/v2/items/${i}`, payload: "x".repeat(60) })), null, 2) },
  ]
  const raw = JSON.stringify(mk())
  const cmdMap = buildCommandMap(mk() as never)
  const fmt = (m: { content: string; tool_call_id?: string }) => formatToolOutput(m.content, m.tool_call_id ? cmdMap.get(m.tool_call_id) : null, {})

  const off = transformMessages(mk() as never, { maxChars: 4000, engines: { dedup: false, lite: false, truncate: false, formatters: false, relevance: false }, formatter: fmt } as never)
  if (JSON.stringify(off.messages) !== raw) throw new Error("formatters:false still formatted")
  if (off.stats.fmtCount !== 0) throw new Error(`fmtCount=${off.stats.fmtCount} with formatters off`)

  const on = transformMessages(mk() as never, { maxChars: 4000, formatter: fmt } as never)
  if (on.stats.fmtCount !== 1) throw new Error(`formatters on did not fire: ${on.stats.fmtCount}`)
})

// Third instance of the same defect: the block walker checked engines.lite/dedup, the string
// walker did not. `lite: false` still collapsed whitespace runs, `dedup: false` still
// collapsed duplicates, and a body with every engine off came back smaller than it went in.
test("transformMessages: every engine flag is honoured on the string path", () => {
  const mk = () => [
    { role: "user", content: "go" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "Bash", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: "line   with    gaps\n" + "x".repeat(5000) },
    { role: "user", content: "again" },
    { role: "assistant", content: null, tool_calls: [{ id: "c2", type: "function", function: { name: "Bash", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c2", content: "line   with    gaps\n" + "x".repeat(5000) },
  ]
  const raw = JSON.stringify(mk())
  const off = { maxChars: 4000, engines: { dedup: false, lite: false, truncate: false, formatters: false, relevance: false } }
  const r = transformMessages(mk() as never, off as never)
  if (JSON.stringify(r.messages) !== raw) throw new Error("all engines off still rewrote the body")
  const nonzero = Object.entries(r.stats).filter(([, v]) => v !== 0)
  if (nonzero.length) throw new Error(`stats moved with every engine off: ${JSON.stringify(nonzero)}`)
})
