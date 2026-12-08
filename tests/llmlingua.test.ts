// llmlingua.ts had no test file (AGENTS: one per module). The engine is opt-in, but it mutates
// the request body and its output must be freezeable or the BERT pass re-runs every turn. These
// cases pin the contract with a fake compressor — no 57 MB download, no network.
import { test } from "bun:test"
import { applyLlmlingua, setCompressorForTest, writeBack } from "../lib/llmlingua.ts"
import { fnv1a32 } from "../lib/engines.ts"
import type { AgentBody, ParsedOptions } from "../lib/types.ts"

const cfg = (llmlingua: boolean): ParsedOptions => ({ enabled: true, engines: { llmlingua } }) as unknown as ParsedOptions
const noop = () => {}

type Fake = { compress: (text: string, opts: { rate: number }) => Promise<string> }
function withCompressor(fn: (text: string) => Promise<string>, run: () => Promise<void>): Promise<void> {
  setCompressorForTest({ compress: async (t: string) => fn(t) } as Fake)
  return run().finally(() => setCompressorForTest(null))
}

const bodyWith = (content: string): AgentBody => ({ model: "m", messages: [{ role: "user", content }, { role: "assistant", content: "ok" }] }) as AgentBody

test("applyLlmlingua: a no-op when the flag is off", async () => {
  const b = bodyWith("x".repeat(4000))
  const before = JSON.stringify(b)
  const r = await applyLlmlingua(b, cfg(false), undefined, noop)
  if (r.count !== 0 || r.fresh.length !== 0) throw new Error("did work with the flag off")
  if (JSON.stringify(b) !== before) throw new Error("mutated the body with the flag off")
})

test("applyLlmlingua: compresses, archives the TRUE original, and returns a freeze pair", async () => {
  const original = "The quick brown fox jumps over the lazy dog. ".repeat(60)
  const b = bodyWith(original)
  const archived: Array<[string, string]> = []
  await withCompressor(async () => "compressed", async () => {
    const r = await applyLlmlingua(b, cfg(true), (h, t) => archived.push([h, t]), noop)
    if (r.count !== 1) throw new Error(`count=${r.count}`)
    if (r.fresh.length !== 1) throw new Error("no freeze pair returned")
    // the archive must hold the ORIGINAL, not the compressed text
    if (archived.length !== 1 || archived[0][1] !== original) throw new Error("archived the wrong text")
    if (archived[0][0] !== fnv1a32(original)) throw new Error("archive hash is not the original's")
    // the marker hash must be the original's, so recall resolves
    if (!String(b.messages![0].content).includes(`recall:${fnv1a32(original)}`)) throw new Error("marker hash is not the original's")
    // the freeze key must be what the walkers use for a string message: hash(role+NUL+content)
    const expectedKey = fnv1a32("user\u0000" + original)
    if (r.fresh[0][0] !== expectedKey) throw new Error(`freeze key drift: ${r.fresh[0][0]}`)
  })
})

test("applyLlmlingua: rejects a result that is not smaller", async () => {
  const original = "same length output here"
  const b = bodyWith(original)
  await withCompressor(async () => "a longer replacement than the original", async () => {
    const r = await applyLlmlingua(b, cfg(true), undefined, noop)
    if (r.count !== 0) throw new Error("accepted a bigger result")
    if (b.messages![0].content !== original) throw new Error("body mutated anyway")
  })
  // Two independent guards, and both have to hold: the char check is the cheap one, the token
  // check is the honest one. A result can be SHORTER in chars but MORE tokens (multibyte ->
  // ASCII), which is exactly the case the char check alone would wave through.
  // 2000 ASCII chars = 500 tok. 600 astral chars = 1200 chars but 4800 bytes = 1200 tok:
  // the char check passes it (1200 < 2000), the token check must reject it (1200 > 500).
  const ascii = "a".repeat(2000)
  const b2 = bodyWith(ascii)
  await withCompressor(async () => "\u{1D11E}".repeat(600), async () => {
    const r = await applyLlmlingua(b2, cfg(true), undefined, noop)
    if (r.count !== 0) throw new Error("accepted a char-shorter but token-heavier result")
    if (b2.messages![0].content !== ascii) throw new Error("body mutated anyway")
  })
})

test("applyLlmlingua: one failing target does not abort the others", async () => {
  const a = "first target " + "a".repeat(3000)
  const c = "second target " + "b".repeat(3000)
  const b = { model: "m", messages: [{ role: "user", content: a }, { role: "user", content: c }] } as AgentBody
  let n = 0
  await withCompressor(async () => {
    n++
    if (n === 1) throw new Error("boom")
    return "short"
  }, async () => {
    const r = await applyLlmlingua(b, cfg(true), undefined, noop)
    if (r.count !== 1) throw new Error(`count=${r.count}, expected the second target to survive`)
  })
})

test("writeBack: replaces only the exact original, once", () => {
  const b = { model: "m", messages: [
    { role: "user", content: "alpha" },
    { role: "user", content: [{ type: "text", text: "beta" }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "gamma" }] },
    { role: "user", content: "alpha" },
  ] } as unknown as AgentBody
  writeBack(b, "beta", "BETA")
  if ((b.messages![1].content as Array<{ text: string }>)[0].text !== "BETA") throw new Error("text block not written")
  writeBack(b, "gamma", "GAMMA")
  if ((b.messages![2].content as Array<{ content: string }>)[0].content !== "GAMMA") throw new Error("tool_result not written")
  // "alpha" appears twice; only the first is replaced
  writeBack(b, "alpha", "ALPHA")
  if (b.messages![0].content !== "ALPHA") throw new Error("first occurrence not written")
  if (b.messages![3].content !== "alpha") throw new Error("second occurrence was rewritten")
})