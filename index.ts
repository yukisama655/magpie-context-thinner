// context-thinner OpenCode-plugin surface: recall + stats tools, served by magpie at
// /mcp/magpie/tools to every agent. Recall returns the exact archived original AND
// credits the expansion into the ledger (honest accounting: net = gross − expansions).
import { tool } from "@opencode-ai/plugin"
import { estimateTokens } from "./lib/engines.ts"
import { aggregate } from "./lib/ledger.ts"
import { createStore } from "./lib/store.ts"

const store = createStore()

export const ContextThinner = async () => ({
  tool: {
    recall: tool({
      description:
        "Fetch the full original text behind a context-thinner:recall:<hash> marker (truncated or formatted tool output). Returns the exact archived bytes.",
      args: { hash: tool.schema.string().describe("The 8-hex hash from the context-thinner:recall marker") },
      async execute({ hash }) {
        const h = String(hash).trim()
        const text = await store.recall(h)
        if (text === null) return `No stored original for hash ${h} (expired, pruned, or never stored).`
        await store.ledger({ t: new Date().toISOString(), kind: "recall", hash: h, chars: text.length, tok: estimateTokens(text) })
        return text
      },
    }),
    stats: tool({
      description: "Context-thinner savings so far: gross saved, recall expansions, net. Estimates in tokens (bytes/4).",
      args: {},
      async execute() {
        const a = await aggregate()
        return JSON.stringify(a, null, 2)
      },
    }),
  },
})