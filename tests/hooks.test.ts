import { test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { onRequest } from "../hooks.ts"
import { bufferRows } from "../lib/page.ts"
import type { AgentBody } from "../lib/types.ts"

// Every def body needs >= FOLD_MIN_BODY_LINES (4) lines or formatCodeFold declines by design.
const CODE = [
  "import os",
  ...Array.from({ length: 60 }, (_, i) =>
    [
      `    def handler_${i}(self, event):`,
      `        step_a = event * ${i} + os.path.getsize('./data/${i}a.bin')`,
      `        step_b = event * ${i} + os.path.getsize('./data/${i}b.bin')`,
      `        step_c = step_a + step_b`,
      `        return step_c`,
    ].join("\n"),
  ),
].join("\n")

function env(): string {
  const root = mkdtempSync(join(tmpdir(), "tg-hooks-test-"))
  process.env.HEPHAESTUS_CONTEXT_THINNER_STORE = join(root, "store")
  return root
}

function bodyWith(code: string): AgentBody {
  return {
    model: "test-model",
    messages: [
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "sed -n 1,400p service.py" }) } }] },
      { role: "tool", tool_call_id: "c1", content: code },
    ],
  }
}

// onRequest short-circuits when `enabled` is not exactly true, so every case here has to
// opt in explicitly — otherwise the assertions pass vacuously on an untouched body.
const on = (engines: Record<string, unknown>) => ({ options: { enabled: true, engines } }) as never

test("onRequest: codeFold flag reaches the formatter (string path)", async () => {
  const root = env()
  try {
    const off = await onRequest(bodyWith(CODE), on({ formatters: true }))
    const folded = await onRequest(bodyWith(CODE), on({ formatters: true, codeFold: true }))
    if (!off || !folded || !off.messages || !folded.messages) throw new Error("onRequest returned undefined (fail-open) with formatters enabled")
    const offText = String(off.messages[1].content)
    const onText = String(folded.messages[1].content)
    if (offText.includes("code folded:")) throw new Error("folded with codeFold off")
    if (!onText.includes("code folded:")) throw new Error("codeFold on did not fold — flag never reached the formatter")
    if (onText.length >= offText.length) throw new Error(`fold did not shrink: ${offText.length} → ${onText.length}`)
  } finally {
    delete process.env.HEPHAESTUS_CONTEXT_THINNER_STORE
    rmSync(root, { recursive: true, force: true })
  }
})

test("onRequest: Anthropic block body folds too", async () => {
  const root = env()
  try {
    const body: AgentBody = {
      model: "test-model",
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "bash", input: { command: "sed -n 1,400p service.py" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: CODE }] },
      ],
    }
    const out = await onRequest(body, on({ formatters: true, codeFold: true }))
    if (!out || !out.messages) throw new Error("onRequest returned undefined")
    // the tool_result block keeps a string content — the fold marker is inside it.
    const block = (out.messages[1].content as Array<{ content: string }>)[0]
    if (!String(block.content).includes("code folded:")) throw new Error("block path did not fold")
  } finally {
    delete process.env.HEPHAESTUS_CONTEXT_THINNER_STORE
    rmSync(root, { recursive: true, force: true })
  }
})

// relevance + minRelevanceSavings: 0 is the reachable inflation path: the filter drops a
// little, then the recall marker is appended on top, so the request ends up bigger.
const INFLATING = "The build number 4711 finished at 10:22:31 with exit code 0. ".repeat(20) + "That is all."

// hooks.ts calls createStore() at module scope, so HEPHAESTUS_CONTEXT_THINNER_STORE set inside a
// test lands too late — the ledger goes to the real store dir. Assert on the returned body:
// that is the contract the host sees.

test("onRequest: reverts to the original when the pipeline inflates the request", async () => {
  const root = env()
  try {
    const out = await onRequest(
      { model: "m", messages: [{ role: "user", content: "check the build" }, { role: "assistant", content: "ok" }, { role: "user", content: INFLATING }] } as AgentBody,
      on({ minRelevanceSavings: 0, protectNewest: 0 }),
    )
    if (!out || !out.messages) throw new Error("onRequest returned undefined")
    if (out.messages[2].content !== INFLATING) throw new Error("inflated transform was sent instead of the original")
    // a second pass must be stable: the guard is not fighting the engines turn over turn
    const again = await onRequest(
      { model: "m", messages: [{ role: "user", content: "check the build" }, { role: "assistant", content: "ok" }, { role: "user", content: INFLATING }] } as AgentBody,
      on({ minRelevanceSavings: 0, protectNewest: 0 }),
    )
    if (!again || !again.messages || again.messages[2].content !== INFLATING) throw new Error("guard is not stable across turns")
  } finally {
    delete process.env.HEPHAESTUS_CONTEXT_THINNER_STORE
    rmSync(root, { recursive: true, force: true })
  }
})

test("onRequest: an intentional prefix addition (terse) is not treated as inflation", async () => {
  const root = env()
  try {
    const out = await onRequest(
      { model: "m", messages: [{ role: "system", content: "You are a helpful assistant." }, { role: "user", content: "hi" }] } as AgentBody,
      on({ terseOutput: true }),
    )
    if (!out || !out.messages) throw new Error("onRequest returned undefined")
    const sys = out.messages[0].content
    if (!String(sys).includes("[context-thinner:tone]")) throw new Error("terse suffix was reverted — the guard is too eager")
    if (String(sys).includes("context-thinner: pipeline")) throw new Error("guard leaked into the system prompt")
  } finally {
    delete process.env.HEPHAESTUS_CONTEXT_THINNER_STORE
    rmSync(root, { recursive: true, force: true })
  }
})
// The inflation guard compared message tokens only. A turn that prunes 8k tokens of tool
// catalog but grows the messages slightly is a net win, yet it was reverted and the whole
// catalog re-sent. toolsPrunedTok now counts against the request size.
test("onRequest: tool pruning is not reverted by the inflation guard", async () => {
  const root = env()
  const dir = join(root, "store")
  const { mkdirSync, writeFileSync } = await import("node:fs")
  mkdirSync(join(dir, "tools"), { recursive: true })
  // sessionKey() prefixes ctx.session with "s"; state says the prune decision is already made
  writeFileSync(join(dir, "tools", "sinfl.json"), JSON.stringify({ requests: 11, called: ["read"], pruned: true, removed: ["huge_unused_tool"] }))

  const body = {
    model: "m",
    messages: [
      { role: "user", content: "go" },
      { role: "tool", content: "plain prose output " + "w".repeat(3000) },
    ],
    tools: [
      { type: "function", function: { name: "read", description: "r", parameters: {} } },
      { type: "function", function: { name: "huge_unused_tool", description: "d".repeat(30000), parameters: {} } },
    ],
  } as unknown as AgentBody

  const out = await onRequest(body, { agent: "a", model: "m", protocol: "openai", cwd: "/x", session: "infl", options: { enabled: true, engines: { toolsPrune: true } } } as never)
  if (!out || !Array.isArray(out.tools)) throw new Error("onRequest returned no body")
  const names = out.tools.map((t) => t?.function?.name || t?.name || "")
  if (names.includes("huge_unused_tool")) throw new Error(`prune was reverted by the inflation guard: ${JSON.stringify(names)}`)
})

// The meter is worth an end-to-end test and not only a unit one: parseOptions is the only place the
// flag is read, and an engine key missing from ENGINE_KEYS is dropped silently with a warning nobody
// sees. Turning the flag on and finding the line in the body is what proves the wiring.
test("onRequest: meter on puts one line in the newest user message, off leaves the body alone", async () => {
  const root = env()
  try {
    const make = (): AgentBody => ({
      model: "test-model",
      messages: [
        { role: "system", content: "you are a test" },
        { role: "user", content: "first question" },
        { role: "assistant", content: "an answer" },
        { role: "user", content: "second question" },
      ],
    })
    const without = await onRequest(make(), on({}))
    if (!without || !without.messages) throw new Error("onRequest returned undefined with meter off")
    if (JSON.stringify(without.messages).includes("[context-thinner:meter]")) throw new Error("meter ran while off")

    const withMeter = await onRequest(make(), on({ meter: true }))
    if (!withMeter || !withMeter.messages) throw new Error("onRequest returned undefined with meter on")
    const last = String(withMeter.messages[3].content)
    if (!last.startsWith("second question")) throw new Error("meter replaced the user text instead of following it")
    if (!last.includes("[context-thinner:meter]")) throw new Error("meter on did not append the line")
    if (withMeter.messages.length !== 4) throw new Error("meter changed the message count")
    if (String(withMeter.messages[1].content) !== "first question") throw new Error("an older user message moved")

    // The price of the meter is recorded, which is the whole point of showing it on the page. Read
    // it from the publish buffer, not the ledger: that buffer is exactly what the page is built
    // from, and going through it keeps the test out of the real store file.
    const rows = bufferRows()
    const row = rows[rows.length - 1]
    if (!row) throw new Error("no row reached the page buffer")
    if (typeof row.meterTok !== "number" || row.meterTok <= 0) throw new Error(`meterTok not priced: ${String(row.meterTok)}`)
  } finally {
    delete process.env.HEPHAESTUS_CONTEXT_THINNER_STORE
    rmSync(root, { recursive: true, force: true })
  }
})
