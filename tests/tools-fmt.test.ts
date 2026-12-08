import { test } from "bun:test"
import { emptyToolState, collectCalledTools, pruneTools } from "../lib/tools.ts"
import { formatGrep, formatTable, formatInstall } from "../lib/fmt-more.ts"
import type { ToolDef } from "../lib/types.ts"

const tool = (name: string) => ({ type: "function", function: { name, parameters: { type: "object", properties: { a: { type: "string" } } } } })
const catalog = [tool("read"), tool("edit"), tool("bash"), tool("browser_click"), tool("browser_scroll"), tool("weather_lookup")]

test("tools: no prune before minPrompts; core tools never pruned; pruned set frozen byte-stable", () => {
  const state = emptyToolState()
  const opts = { toolsMinPrompts: 3, coreTools: ["read", "edit", "bash"] }
  const mkBody = (withCalls: boolean) => ({
    tools: JSON.parse(JSON.stringify(catalog)),
    messages: withCalls
      ? [{ role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] }, { role: "user", content: "x" }]
      : [{ role: "user", content: "x" }],
  })
  const b1 = mkBody(true)
  const r1 = pruneTools(b1, state, opts)!
  if (r1.prunedNow !== false || b1.tools.length !== 6) throw new Error("pruned before minPrompts")
  const b2 = mkBody(true)
  pruneTools(b2, state, opts)
  const b3 = mkBody(true)
  const r3 = pruneTools(b3, state, opts)!
  if (r3.prunedNow !== true) throw new Error("expected prune at minPrompts")
  if (b3.tools.length !== 3) throw new Error(`kept ${b3.tools.length}, want read/edit/bash only`)
  if (b3.tools.some((t: ToolDef) => t.function!.name!.includes("browser") || t.function!.name === "weather_lookup")) throw new Error("core violated")
  // freeze rule: next requests apply the SAME set byte-stable
  const b4 = mkBody(false) // no new calls this turn
  pruneTools(b4, state, opts)
  if (b4.tools.length !== 3) throw new Error("pruned set drifted")
})

test("tools: a tool called later still pruned only if never called in session", () => {
  const state = emptyToolState()
  const opts = { toolsMinPrompts: 2, coreTools: [] }
  const body = { tools: [tool("alpha"), tool("beta")], messages: [{ role: "user", content: "x" }] }
  pruneTools(body, state, opts)
  // alpha gets called mid-session
  state.called.push("alpha")
  const body2 = { tools: JSON.parse(JSON.stringify(body.tools)), messages: [{ role: "user", content: "y" }] }
  const r2 = pruneTools(body2, state, opts)!
  if (r2.prunedNow !== true) throw new Error("expected prune on 2nd request")
  const kept = body2.tools.map((t: ToolDef) => t.function!.name)
  if (!kept.includes("alpha")) throw new Error("called tool pruned!")
})

test("tools: collectCalledTools reads chat tool_calls and anthropic tool_use", () => {
  const called = collectCalledTools([
    { role: "assistant", tool_calls: [{ function: { name: "Read" } }] },
    { role: "assistant", content: [{ type: "tool_use", name: "Grep" }] },
  ])
  if (!called.has("Read") || !called.has("Grep")) throw new Error("learning missed a protocol")
})

test("grep formatter: groups by file, caps, disclosed", () => {
  const lines = []
  for (let f = 0; f < 5; f++) for (let i = 0; i < 12; i++) lines.push(`src/file${f}.ts:${i + 1}:  export const x${i} = ${i}`)
  const out = formatGrep(lines.join("\n"))
  if (!out) throw new Error("expected formatting")
  if (!out.text.includes("src/file0.ts: 12 matches")) throw new Error("group header missing")
  if (!out.text.includes("[shown/60 match lines shown]") && !out.text.includes("match lines shown]")) throw new Error("count line missing")
  if (out.text.length >= lines.join("\n").length) throw new Error("no savings")
})

test("grep formatter: non-grep lines fail safe to null", () => {
  if (formatGrep(Array.from({ length: 30 }, (_, i) => `plain line ${i} without colons structure`).join("\n")) !== null)
    throw new Error("should bail on non-grep shape")
})

test("table formatter: keeps header + first rows, counts tail", () => {
  const rows = ["NAME | STATUS | AGE"]
  for (let i = 0; i < 25; i++) rows.push(`pod-${i} | Running | ${i}d`)
  const out = formatTable(rows.join("\n"))
  if (!out) throw new Error("expected formatting")
  if (!out.text.includes("NAME | STATUS | AGE")) throw new Error("header lost")
  if (!out.text.includes("15 more rows")) throw new Error("tail count missing")
  if (out.text.includes("pod-24")) throw new Error("tail row survived")
})

test("install formatter: strips progress noise, keeps verdicts", () => {
  const lines = []
  for (let i = 0; i < 30; i++) lines.push(`⠋ ${i}/400`)
  lines.push("npm warn deprecated left-pad@1.0.0", "found 0 vulnerabilities", "added 52 packages in 4s")
  const out = formatInstall(lines.join("\n"))
  if (!out) throw new Error("expected formatting")
  if (out.text.includes("⠋")) throw new Error("spinner survived")
  if (!out.text.includes("npm warn deprecated left-pad@1.0.0")) throw new Error("warning lost")
  if (!out.text.includes("added 52 packages in 4s")) throw new Error("verdict lost")
})

test("json tabular: homogeneous arrays collapse to columns|rows", async () => {
  const { formatJsonArray } = await import("../lib/formatters.ts")
  const arr = Array.from({ length: 60 }, (_, i) => ({ id: i, name: `pod-${i}`, status: "Running" }))
  const out = formatJsonArray(JSON.stringify(arr))
  if (!out) throw new Error("expected formatting")
  if (!out.text.startsWith("[60 rows; columns: id, name, status]")) throw new Error(`header: ${out.text.slice(0, 60)}`)
  if (!out.text.includes("more rows")) throw new Error("disclosure missing")
  if (out.text.includes("}")) throw new Error("should be table form, not JSON")
})

test("tools: a tool ADDED mid-session survives the frozen prune (removed-names contract)", () => {
  const state = emptyToolState()
  const opts = { toolsMinPrompts: 2, coreTools: [] }
  const b1 = { tools: [tool("alpha"), tool("beta")], messages: [{ role: "user", content: "x" }] }
  pruneTools(b1, state, opts) // request 1
  const b2 = { tools: JSON.parse(JSON.stringify(b1.tools)), messages: [{ role: "user", content: "y" }] }
  const r2 = pruneTools(b2, state, opts)! // request 2 → prune fires
  if (r2.prunedNow !== true) throw new Error("expected prune")
  // client adds a brand-new tool between requests — it must NOT be dropped
  const b3 = { tools: [...JSON.parse(JSON.stringify(b2.tools)), tool("gamma_new")], messages: [{ role: "user", content: "z" }] }
  pruneTools(b3, state, opts)
  const names = b3.tools.map((t) => t.function!.name)
  if (!names.includes("gamma_new")) throw new Error("new tool dropped by stale keep-set")
  if (names.includes("beta")) throw new Error("removed tool resurrected")
})
