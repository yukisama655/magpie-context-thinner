// HMAC signing for the evidence ledger (AGENTS rule 4: every claim in the ledger is signed,
// append-only). Mirrors factory/ledger.py so both sides of the factory sign the same way:
// HMAC-SHA256 over the canonical JSON form of the record *without* its signature field.
//
// Canonical form is byte-stable: keys sorted, no whitespace, ASCII-escaped. The signature
// therefore covers the record's actual key set — an added or removed optional field breaks
// verification, which is the point.
//
// The secret is per-install and never committed: $FACTORY_SECRET, else `<store>/.secret`,
// created with 32 random bytes on first use. Losing it makes past rows unverifiable, so it
// lives next to the ledger it protects.
import { createHmac, randomBytes } from "node:crypto"
import { readFile, writeFile, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { storeDir } from "./store.ts"

const SECRET_FILE = ".secret"
const ENV_SECRET = "FACTORY_SECRET"

export function canonical(record: Record<string, unknown>): string {
  const body: Record<string, unknown> = {}
  for (const k of Object.keys(record).sort()) {
    if (k === "signature") continue
    body[k] = record[k]
  }
  return JSON.stringify(body)
}

export function sign(record: Record<string, unknown>, secret: string): string {
  return createHmac("sha256", secret).update(canonical(record), "utf8").digest("hex")
}

let cached: { dir: string; secret: string } | null = null
// One creation per store dir: two concurrent callers must not each generate a key, or half the
// ledger would be signed with a secret that is not the one on disk (audit B5b).
const creating = new Map<string, Promise<string>>()

async function createSecret(dir: string): Promise<string> {
  const path = join(dir, SECRET_FILE)
  const generated = randomBytes(32).toString("hex")
  // 0o700 on the dir, 0o600 on the key: the store holds recall blobs (source the model saw)
  // and the ledger; the signing key must not be readable by other local users.
  await mkdir(dir, { recursive: true, mode: 0o700 })
  try {
    // `wx` is the exclusion: whoever creates the file first owns the key. A plain write would
    // have two processes overwrite each other and invalidate every row already signed.
    await writeFile(path, generated, { encoding: "utf8", mode: 0o600, flag: "wx" })
    return generated
  } catch (error) {
    if ((error as { code?: string })?.code !== "EEXIST") throw error
    for (let attempt = 0; attempt < 5; attempt++) {
      const existing = (await readFile(path, "utf8").catch(() => "")).trim()
      if (existing) return existing
      await new Promise((resolve) => setTimeout(resolve, 10)) // the other process is mid-create
    }
    // Still empty after retries: an interrupted create left it behind, so finish it.
    await writeFile(path, generated, { encoding: "utf8", mode: 0o600 })
    return generated
  }
}

// Resolved lazily and cached per store dir: the hook writes a row on every request, and a
// read+create per turn on the same install would be pure overhead.
export async function resolveSecret(dir: string = storeDir()): Promise<string> {
  const fromEnv = process.env[ENV_SECRET]
  if (fromEnv) return fromEnv
  if (cached && cached.dir === dir) return cached.secret
  const inflight = creating.get(dir)
  if (inflight) return inflight
  // A key that cannot be persisted must NOT be used: rows signed with it would fail
  // verification after a restart, and the ledger would silently lose its history (audit B5).
  // Throwing is the contract — an unsigned claim is worse than none.
  const job = createSecret(dir)
    .then((secret) => {
      cached = { dir, secret }
      return secret
    })
    .finally(() => creating.delete(dir))
  creating.set(dir, job)
  return job
}

export function verifyRow(row: Record<string, unknown>, secret: string): boolean {
  const sig = row.signature
  if (typeof sig !== "string" || sig.length !== 64) return false
  const expected = sign(row, secret)
  if (expected.length !== sig.length) return false
  // constant-time compare; lengths already equal
  let diff = 0
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i)
  return diff === 0
}

// Sign a row in place and return it. Optional fields that are absent stay absent (never null)
// so the signature covers exactly the keys that were written.
export async function signRow(row: Record<string, unknown>, dir: string = storeDir()): Promise<Record<string, unknown>> {
  const secret = await resolveSecret(dir)
  row.signature = sign(row, secret)
  return row
}