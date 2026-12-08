// Second audit batch (2026-12-08): persistence, pruning, redaction.
// Each test fails on the code as it was before the fix.
import { test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

test("B5: a secret that cannot be persisted is an error, never an in-memory key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-secret-"))
  try {
    // A regular file where the store directory should be: mkdir and write both fail.
    const blocker = join(dir, "blocker")
    writeFileSync(blocker, "x")
    const { resolveSecret } = await import("../lib/sign.ts")
    let threw = false
    try {
      await resolveSecret(join(blocker, "store"))
    } catch {
      threw = true
    }
    if (!threw) throw new Error("secret was used without being persisted: rows signed with it can never verify")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("B5b: concurrent secret creation converges on one key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-secret2-"))
  try {
    const { resolveSecret } = await import("../lib/sign.ts")
    const [a, b] = await Promise.all([resolveSecret(join(dir, "s1")), resolveSecret(join(dir, "s1"))])
    if (a !== b) throw new Error("two keys were generated for one store: half the ledger would not verify")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("B7: prune never follows a linked directory out of the store", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-prune-"))
  try {
    const outside = join(dir, "outside")
    mkdirSync(outside, { recursive: true })
    const victim = join(outside, "keep-me.txt")
    writeFileSync(victim, "user data")
    const old = new Date(Date.now() - 30 * 24 * 3600 * 1000)
    utimesSync(victim, old, old)

    const store = join(dir, "store")
    mkdirSync(store, { recursive: true })
    symlinkSync(outside, join(store, "freeze"), "junction")

    const { createStore } = await import("../lib/store.ts")
    // remember() runs the sweep; an empty archive is enough to trigger it.
    await createStore(store).remember("00000000", "x")
    if (!existsSync(victim)) throw new Error("prune deleted a file outside the store through a junction")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("B10: a failed ledger rotation keeps the archive it already had", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-rotate-"))
  try {
    const live = join(dir, "usage.jsonl")
    const old = live + ".old"
    const pending = live + ".next"
    writeFileSync(live, '{"a":1}\n')
    writeFileSync(old, "GENERATION-1")
    mkdirSync(pending) // forces the rename aside to fail

    const { rotateLedgerForTest } = await import("../lib/store.ts")
    await rotateLedgerForTest(live)
    if (!existsSync(old) || readFileSync(old, "utf8") !== "GENERATION-1")
      throw new Error("rotation deleted the previous generation before it had a new one to keep")
    if (!existsSync(live)) throw new Error("rotation lost the live file too")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("B9: stored micro-skill commands are redacted before they can reach a system prompt", async () => {
  const { recordCommands, microSkillsBlock } = await import("../lib/skills.ts")
  const state: any = { cwd: "/p", cmds: {} }
  const call = (command: string) => ({ role: "assistant", tool_calls: [{ function: { name: "bash", arguments: JSON.stringify({ command }) } }] })
  for (let i = 0; i < 2; i++) {
    recordCommands(state, [
      call('curl -H "Authorization: Bearer sk-live-abcdef0123456789abcdef" https://api.example.com/x'),
      call("TOKEN=ghp_1234567890abcdefghijklmnopqrstuvwxyz npm run build"),
    ] as any)
  }
  const stored = Object.keys(state.cmds).join(" | ")
  for (const secret of ["sk-live-abcdef0123456789abcdef", "ghp_1234567890abcdefghijklmnopqrstuvwxyz"]) {
    if (stored.includes(secret)) throw new Error(`secret persisted into the store: ${stored}`)
  }
  // Defence in depth: a store written by an older version must not leak either.
  const block = microSkillsBlock({ cwd: "/p", cmds: { 'curl -H "Authorization: Bearer sk-live-abcdef0123456789abcdef"': 3 } })
  if (block && block.includes("sk-live-abcdef0123456789abcdef")) throw new Error("microSkillsBlock injected a stored secret")
})
