# context-thinner — a magpie plugin

TypeScript throughout (Bun runs `.ts` natively — no build step); `bun run typecheck` for strict types.
That one needs the dev dependencies (`bun install`); `bun test` and `bun run eval` run on a
bare clone with no `node_modules` at all.

Gateway-side token reduction for [magpie](https://usemagpie.ai). One install serves
every harness pointed at magpie's gateway (dsh, Claude Code, anything
OpenAI-compatible). Part of the Hephaestus `token-optimize` subsystem.

## Engines (all fail-open, prose-only, default OFF)

| Engine | Default | What it does | Safe because |
|---|---|---|---|
| `dedup` | on | Exact-duplicate string contents older than the newest turn → `[context-thinner:dup:of <hash>]` | The original copy stays earlier in the same conversation — zero information leaves the context |
| `formatters` | on | Command-aware compression of tool outputs (pytest/jest/go/cargo, git status, git diff, grep, JSON arrays, log spam), correlated via tool_call_id — observation only, never rewrites commands | Failure blocks + final counts always kept; inline disclosure + recall archive |
| `lite` | on | Collapse mid-line whitespace runs in prose | Leading indentation is semantic — untouched; JSON/code/errors classified protected |
| `truncate` | on | Long prose → head + tail + recall marker, original archived | Fidelity gate (URLs/SHA/env/path 100%, numbers ≥95%) + never-worse |
| `relevance` | on | Sentence-level filter against the last user query; sentences with digits/URLs/errors/paths always kept | Fires only ≥30% savings; recall archive |
| `staleReads` | **off** | A file Read superseded by a strictly-later Read/Write of the same path → stub + recall (OmniRoute read-lifecycle) | Opt-in; conservative tool names, exact paths; latest read intact |
| `fuzzyDedup` | **off** | Near-duplicate tool outputs (3-word shingles, Jaccard ≥0.95) → `dup~` marker | Opt-in; long outputs only in practice; original archived |
| `terseOutput` | **off** | Appends an idempotent tone suffix to the system prompt (ponytail-informed) | Opt-in; one-time prefix cost, then stable |
| `llmlingua` | **off** | Model-based prose pruning via LLMLingua-2 TinyBERT (57 MB, downloads on first use; lazy import, fail-open if absent) | Opt-in; fidelity gate still applies; runs **before** the deterministic engines so its recall archive holds the true original and its output is freezeable. Verified: −44% chars on repetitive prose, 188 ms CPU |
| `codeFold` | **off** | AST-lite fold of tool-result code bodies: signatures + imports verbatim, bodies → `[body folded: N lines]` (indentation for Python, brace-depth for C-style; web-tree-sitter does not initialize under Bun today) | Opt-in; **recommended for exploration sessions** — do not fold the file the agent is about to edit; recall archive; sandbox: −62% on a 25-function Python payload |
| `freezeTtlMs` | 300000 | Provider prompt caches expire ≈5 min (headroom ttl_estimator): an idle-expired session resets its freeze map — the cache is cold anyway, so re-transforming costs nothing extra | Instrumented |
| `microSkills` | **off** | Learns the shell commands a project actually runs (from bash tool calls, per cwd, persisted) and injects the top repeated ones into the system prompt on a session's first request (TokenEconomizer micro-skills, heuristic form — command lines only, no conversation content stored) | Opt-in; only commands seen ≥2×; idempotent marker |
| `toolsPrune` | **off** | Prunes never-called tools from the request catalog after `toolsMinPrompts` requests, then freezes the set for the session (paritok/TokenEconomizer); `coreTools` whitelist always kept; next session restores automatically | Opt-in; reversible by construction; byte-stable per session (cache-safe) |
| `volatileReport` | on | CacheAligner-lite: counts messages carrying volatile tokens (ISO timestamps, epoch-ms, long hex) that can never freeze — reported in the ledger, **never rewritten** | Pure instrumentation |
| `purgeErrors` | **off** | An errored tool output older than `purgeAfterTurns` messages → placeholder + recall; the fact of the error survives, the bulk goes to archive (leanctx PurgeErrorsStrategy) | Opt-in; fresh errors in the protected zone stay verbatim |
| `structuralAssert` | on | leanctx agent-structural invariants checked before send: message count, roles, tool-id linkage, tool_use arguments byte-identical — violation ⇒ the ORIGINAL request is sent (fail-closed to passthrough) | Default-on safety net; checker bug never blocks (verifier fail-open) |
| `meter` | **off** | Appends one line to the tail of the newest user message — `[context-thinner:meter] ctx 41.8k tok · cut 1.3k (3.2%)` — so the model can see the size of what it carries ([Freehand](https://github.com/microsoft/FreeHand)'s meter, not its instructions) | Tail only, so the prefix stays byte-identical and the provider cache is untouched; costs ~7 tok a turn, and the page prices that against this very engine |

Protection rules (loss-tolerance router, leanctx-style): JSON, code fences, stack
traces / error-like text, key-dense structured blobs, `system` messages, non-string
(multimodal) contents, and the newest `protectNewest` messages are **never touched**.

## Install

```sh
magpie plugin add <path-to-context-thinner>     # folder loads where it is
magpie plugin options context-thinner '{"enabled":true}'   # engines off by default
magpie plugin                                # should list: async gateway hook + tools
```

Options (JSON via `magpie plugin options context-thinner '<json>'`):

```json
{
  "enabled": true,
  "engines": { "dedup": true, "lite": true, "truncate": true },
  "maxChars": 4000,
  "minDupLen": 120,
  "protectNewest": 1,
  "purgeAfterTurns": 4,
  "minRelevanceSavings": 0.3
}
```

`purgeAfterTurns` is how many messages back `purgeErrors` reaches. `minRelevanceSavings`
is the minimum fraction `relevance` must drop before it fires at all — raising it makes the
engine more conservative.

`"enabled": false` (the default) makes the plugin a no-op: every request passes
through untouched.

## Recall

The tool hook serves `context-thinner_recall` on magpie's MCP endpoint
(`/mcp/magpie/tools`). An agent reading a `[context-thinner:recall:<hash>]` marker calls
it with the hash to fetch the exact archived original. Store:
`~/.config/magpie/context-thinner-store/` (override: `HEPHAESTUS_CONTEXT_THINNER_STORE`),
capped at 200 files, oldest pruned. Saving fails silently — losing recall never
breaks a request.

## Evidence ledger

Every request with savings appends a JSONL row (timestamps, agent, model, in/out/saved
tokens, per-engine counts) to `context-thinner-store/usage.jsonl`. One estimator for the whole
plugin — bytes/4 (`lib/count.ts`). A gpt-4o tokenizer was tried and rejected: one 400-char
encode costs 19.4 ms against 0.002 ms here (~8400x), and the engines call it in tight loops.
Two estimators were worse still — the ledger used to add bytes/4 to tokenizer counts, 2.3x
apart on the same sentence. Percentages are reliable; absolute counts are approximate (rtk
honesty rule). `netBenefitTok` = tokens preserved by freeze substitution − tokens added by
entries that made the request bigger (headroom `net_benefit_tokens`).
Savings never credit expansions; requests with net-zero/loss are not logged as saves.

Every row is HMAC-SHA256 signed over its canonical JSON form (AGENTS rule 4, same scheme as
`factory/ledger.py`), so the signature covers the record's actual key set — editing a value,
adding a field or removing one all break verification. The key is `$FACTORY_SECRET` or
`context-thinner-store/.secret`, generated once (32 random bytes, mode 0600) and never committed;
losing it makes past rows unverifiable. The `stats` tool reports `signedRows` / `badSignatures`
so an operator can see whether the history is intact. Rows are signed before the append: if
signing fails, the row is not written, because an unsigned claim is worse than none.

The ledger itself is never pruned — rotation at 5 MB bounds it (`.old` keeps the previous
generation). Recall blobs expire after 7 days; the ledger does not.

### Audit fixes (2026-12-08)

Seven defects found by a source audit plus live probes. Each has a test that fails on the old code
(`tests/audit-fixes.test.ts`).

- **relevance is live-zone only.** It used to filter every message against the *current* query, so
  turn N+1 rewrote bytes already sent and threw away the provider prefix cache (measured: the same
  text became 1864 vs 1784 chars for two queries). Only the newest message may be rewritten now.
- **dedup markers are content-addressed** — `dup:of <hash>` instead of `dup:of #<position>`, because
  a position moves when history is inserted, forked or compacted. The fuzzy marker changed too.
- **purgeErrors now runs on the block path**, not only on the string path.
- **llmlingua passes the fidelity gate** the README always claimed it had.
- **freeze persist is awaited and atomic** (temp file + rename). The old version truncated the live
  file in place and the caller never waited for the write.
- **options are validated**: a string `"true"` for `enabled` is coerced and reported instead of
  silently disabling the plugin; unknown keys warn once.

### Added after the audit (2026-12-08)

- **`git status` formatter.** It was the one command rtk compresses well (a measured 55.6% on a real
  repo) and no engine here touched it at all. The human form is mostly section headers and
  `(use "git restore …")` hints; the formatter keeps the branch and one `<code>  <path>` line per
  entry using porcelain codes, so the paths and the kind of change both survive. Measured 48.1% on
  the same repository state rtk was measured on, 31.7% on the benchmark's denser corpus.

## Testing

```sh
bun test          # 117 unit tests: engines, formatters, fmt-more, semantic, body, tools, codefold, store, freeze, sign, llmlingua, skills, hooks, purge/invariants, audit fixes
bun run eval      # offline corpus: 10 fixtures × (ratio + invariants + idempotency + recall)
bun run bench     # savings + CPU per engine on 3 corpora, with 4 invariants and latency budgets
```

`bun run bench` writes `bench/last-run.json` and exits non-zero when a budget or an invariant
fails. It is a regression gate, not a leaderboard: the invariants are idempotency, prefix-cache
stability across a changing query, fidelity (URL/SHA/path/number survival) and a content-addressed
dedup marker. Measured on this machine (Windows, Bun 1.4.4, 15 runs each):

| engine | saved | p50 |
|---|---|---|
| lite (prose) | 4.1% | 0.56 ms |
| relevance (prose) | 51.2% | 2.69 ms |
| truncate (long prose) | 92.3% | 0.76 ms |
| dedup (2 copies) | 49.9% | 0.18 ms |
| formatters (tool output) | 38.2% | 1.25 ms |
| all (string path) | 56.9% | 3.24 ms |
| git status | 31.7% | 0.05 ms |
| all (block path, 200 msgs) | 17.6% | 1.39 ms |

Integration evidence (2026-10-31 lab): hooks-side body modification verified to reach
the upstream through magpie's gateway (`PROCESSED hello world` echo test); middleware
dedup verified upstream-visible (prompt_tokens 202 → 151); dsh end-to-end through the
sandbox gateway — see `../../docs/magpie-plugin-feasibility-2026-10-31.md`.

## Design sources (all MIT/Apache — license rule respected)

- Loss-tolerance routing & fail-open: jia-gao/leanctx (MIT)
- never-worse guard + recall-marker pattern: rtk-ai/rtk (Apache-2.0 core; engine not copied — BSL)
- Fidelity-gate idea: cheaper-inference/OmniRoute (MIT) — re-implemented, not copied
- dedup-to-ref shape: ojuschugh1/sqz (Apache-2.0/MIT)
- Prefix-freeze (next phase, not in v1): headroomlabs-ai/headroom (Apache-2.0)
