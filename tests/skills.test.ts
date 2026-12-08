// skills.ts had no test file (AGENTS: one per module). It learns shell commands from the
// conversation and injects them into the system prompt — the risk is storing something that is
// not a command line (conversation content) or injecting unbounded text into a cached prefix.
import { test } from "bun:test"
import { recordCommands, microSkillsBlock, isFreshSession } from "../lib/skills.ts"
import type { SkillState } from "../lib/types.ts"
import { MAX_CMDS_FOR_TEST } from "../lib/skills.ts"

const empty = (): SkillState => ({ cwd: "/x", cmds: {} })

const bash = (cmd: string, id = "c1") => ([
  { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "bash", arguments: JSON.stringify({ command: cmd }) } }] },
  { role: "tool", tool_call_id: id, content: "ok" },
]) as never[]

const toolUse = (name: string, input: unknown) => ([{ role: "assistant", content: [{ type: "tool_use", id: "t1", name, input }] }]) as never[]

test("recordCommands: learns only shell tool calls, not conversation text", () => {
  const s = empty()
  recordCommands(s, [
    ...bash("bun test"),
    ...bash("bun run eval"),
    { role: "user", content: "bun test is what I ran yesterday" },
  ] as never[])
  const keys = Object.keys(s.cmds)
  if (keys.length !== 2) throw new Error(`learned ${JSON.stringify(keys)}`)
  if (!keys.includes("bun test")) throw new Error("did not learn the command")
  if (keys.some((k) => k.includes("yesterday"))) throw new Error("learned conversation text")
})

test("recordCommands: ignores non-shell tools and malformed arguments", () => {
  const s = empty()
  recordCommands(s, [
    ...bash("curl https://example.com", "c1"),
    { role: "assistant", content: null, tool_calls: [{ id: "c2", type: "function", function: { name: "read", arguments: JSON.stringify({ file_path: "/etc/passwd" }) } }] },
    // a non-shell tool that DOES carry a `command` field — the only shape that separates the
    // tool-name filter from the argument check (a `read` call has no command to learn)
    { role: "assistant", content: null, tool_calls: [{ id: "c5", type: "function", function: { name: "make", arguments: JSON.stringify({ command: "make build" }) } }] },
    { role: "assistant", content: null, tool_calls: [{ id: "c3", type: "function", function: { name: "bash", arguments: "{not json" } }] },
    { role: "assistant", content: null, tool_calls: [{ id: "c4", type: "function", function: { name: "bash" } }] },
  ] as never[])
  const keys = Object.keys(s.cmds)
  if (keys.length !== 1 || keys[0] !== "curl https://example.com") throw new Error(`learned ${JSON.stringify(keys)}`)
})

test("recordCommands: caps the stored command set", () => {
  const s = empty()
  const msgs: never[] = []
  for (let i = 0; i < MAX_CMDS_FOR_TEST + 40; i++) msgs.push(...bash(`cmd number ${i} here`, `c${i}`))
  recordCommands(s, msgs)
  if (Object.keys(s.cmds).length > MAX_CMDS_FOR_TEST) throw new Error(`grew to ${Object.keys(s.cmds).length}`)
})

test("microSkillsBlock: requires a repeat, then caps and orders by frequency", () => {
  if (microSkillsBlock(empty()) !== null) throw new Error("injected with no commands")
  const once = empty()
  once.cmds["bun test"] = 1
  if (microSkillsBlock(once) !== null) throw new Error("injected a command run once")

  const s = empty()
  s.cmds = { "rare cmd": 2, "often cmd": 9, "mid cmd": 5 }
  const block = microSkillsBlock(s)
  if (!block) throw new Error("no block for repeated commands")
  if (!block.includes("[context-thinner:microskills]")) throw new Error("missing idempotent marker")
  const order = ["often cmd", "mid cmd", "rare cmd"].map((c) => block!.indexOf(c))
  if (!(order[0] < order[1] && order[1] < order[2])) throw new Error(`not frequency-ordered: ${JSON.stringify(order)}`)
})

test("isFreshSession: only an empty freeze map counts as a session's first request", () => {
  // null/undefined is falsy, so the hook must not inject
  if (isFreshSession(null)) throw new Error("null map reported fresh")
  if (isFreshSession(undefined)) throw new Error("undefined map reported fresh")
  if (isFreshSession(new Map()) !== true) throw new Error("empty map is not fresh")
  if (isFreshSession(new Map([["a", "b"]]))) throw new Error("warm map reported fresh")
})