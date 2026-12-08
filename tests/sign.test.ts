// AGENTS rule 4: every claim written to the ledger is HMAC-signed and append-only. A row
// that cannot be verified is worse than no row, so the check has to cover the key set too —
// adding or removing an optional field must break the signature.
import { test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createStore } from "../lib/store.ts"
import { canonical, resolveSecret, sign, signRow, verifyRow } from "../lib/sign.ts"
import { aggregate } from "../lib/ledger.ts"

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "tg-sign-test-"))
  const dir = join(root, "store")
  process.env.HEPHAESTUS_CONTEXT_THINNER_STORE = dir
  return dir
}

function cleanup(dir: string): void {
  delete process.env.HEPHAESTUS_CONTEXT_THINNER_STORE
  rmSync(dir, { recursive: true, force: true })
}

test("canonical: keys sorted, signature excluded, byte-stable", () => {
  const a = canonical({ b: 1, a: 2, signature: "x" })
  const b = canonical({ a: 2, b: 1 })
  if (a !== b) throw new Error(`canonical not stable: ${a} vs ${b}`)
  if (a.includes("signature")) throw new Error("signature leaked into the signed form")
  if (a !== '{"a":2,"b":1}') throw new Error(`unexpected canonical form: ${a}`)
})

test("ledger rows are signed and verify", async () => {
  const dir = scratch()
  try {
    const store = createStore(dir)
    await store.ledger({ t: "2026-01-01T00:00:00Z", kind: "request", agent: "a", savedTok: 10 })
    const row = JSON.parse(readFileSync(join(dir, "usage.jsonl"), "utf8").trim())
    if (typeof row.signature !== "string" || row.signature.length !== 64) throw new Error("row not signed")
    const secret = await resolveSecret(dir)
    if (!verifyRow(row, secret)) throw new Error("freshly written row does not verify")
  } finally {
    cleanup(dir)
  }
})

test("tampering with the value, the key set, or the secret all fail verification", async () => {
  const dir = scratch()
  try {
    const store = createStore(dir)
    await store.ledger({ t: "2026-01-01T00:00:00Z", kind: "request", agent: "a", savedTok: 10 })
    const row = JSON.parse(readFileSync(join(dir, "usage.jsonl"), "utf8").trim())
    const secret = await resolveSecret(dir)

    if (verifyRow({ ...row, savedTok: 999 }, secret)) throw new Error("edited value still verified")
    if (verifyRow({ ...row, extra: 1 }, secret)) throw new Error("added field still verified")
    const { agent, ...withoutAgent } = row
    void agent
    if (verifyRow(withoutAgent, secret)) throw new Error("removed field still verified")
    if (verifyRow(row, "0".repeat(64))) throw new Error("wrong secret still verified")
    if (verifyRow({ ...row, signature: "short" }, secret)) throw new Error("malformed signature verified")
  } finally {
    cleanup(dir)
  }
})

test("the secret is generated once, persisted, and never committed", async () => {
  const dir = scratch()
  try {
    const a = await resolveSecret(dir)
    const b = await resolveSecret(dir)
    if (a !== b) throw new Error("secret regenerated across calls")
    if (!/^[0-9a-f]{64}$/.test(a)) throw new Error(`secret is not 32 random bytes hex: ${a}`)
    const onDisk = readFileSync(join(dir, ".secret"), "utf8").trim()
    if (onDisk !== a) throw new Error("persisted secret differs from the returned one")
    // a different store dir gets a different secret
    const other = join(dir, "other")
    mkdirSync(other, { recursive: true })
    const c = await resolveSecret(other)
    if (c === a) throw new Error("two installs share one secret")
  } finally {
    cleanup(dir)
  }
})

test("FACTORY_SECRET overrides the on-disk secret (same key as the Python ledger)", async () => {
  const dir = scratch()
  try {
    process.env.FACTORY_SECRET = "f".repeat(64)
    const secret = await resolveSecret(dir)
    if (secret !== "f".repeat(64)) throw new Error("env secret not honoured")
    // the env path resolves before any fs access, so nothing is created at all
    let exists = false
    try {
      readdirSync(dir)
      exists = true
    } catch {}
    if (exists) throw new Error("env secret still created the store dir")
    const row = await signRow({ kind: "request", savedTok: 1 }, dir)
    if (!verifyRow(row, "f".repeat(64))) throw new Error("env-signed row does not verify")
    // and it is the same HMAC the Python side would compute
    const pyStyle = sign({ kind: "request", savedTok: 1 }, "f".repeat(64))
    if (row.signature !== pyStyle) throw new Error("signature does not match the canonical form")
  } finally {
    delete process.env.FACTORY_SECRET
    cleanup(dir)
  }
})
// The stats tool is the only operator-facing view of the ledger. If it cannot say whether the
// history verifies, a tampered row just looks like a number.
test("aggregate reports how many rows verify", async () => {
  const dir = scratch()
  try {
    const store = createStore(dir)
    await store.ledger({ t: "t1", kind: "request", savedTok: 100 })
    await store.ledger({ t: "t2", kind: "request", savedTok: 200 })
    const clean = await aggregate()
    if (clean.signedRows !== 2 || clean.badSignatures !== 0) throw new Error(`clean ledger: ${JSON.stringify(clean)}`)

    const lines = readFileSync(join(dir, "usage.jsonl"), "utf8").trim().split("\n")
    const edited = JSON.parse(lines[0])
    edited.savedTok = 99999
    writeFileSync(join(dir, "usage.jsonl"), JSON.stringify(edited) + "\n" + lines[1] + "\n")

    const after = await aggregate()
    if (after.badSignatures !== 1) throw new Error(`tampered row not reported: ${JSON.stringify(after)}`)
    if (after.signedRows !== 1) throw new Error(`good row miscounted: ${JSON.stringify(after)}`)
  } finally {
    cleanup(dir)
  }
})
