// Semantic engines: relevance filtering (OmniRoute relevance port — sentence scoring
// against the last user query, preserve-regex for specifics) and fuzzy session-dedup
// (shingles + Jaccard, OmniRoute fuzzy.ts semantics — opt-in, recall-backed).
import { fnv1a32 } from "./engines.js"
import type { FuzzyIndexEntry, TransformOpts } from "./types.ts"

// A sentence survives automatically if it carries specifics (digits, URLs, errors,
// fences, stack frames, paths, key=value) — OmniRoute SENTENCE_PRESERVE_RE semantics.
const SENTENCE_PRESERVE_RE = /\d|https?:\/\/|(?:Error|Exception|TypeError|RangeError|SyntaxError|ReferenceError|Traceback):|```|^\s*at\s|\/[\w.-]+\/|\w+=\S/i
const SENTENCE_SPLIT_RE = /(?<=[.!?])\s+/
const STOPWORDS = new Set("the a an and or of to in on for with is are was were be been it this that these those as at by from we you they he she i not no but if then than so do did done have has had will would can could should about into over under again more most some such only own same too very just also".split(" "))

function terms(s: string): Set<string> {
  return new Set(
    String(s)
      .toLowerCase()
      .split(/[^a-z0-9_]+/)
      .filter((w) => w.length > 2 && !STOPWORDS.has(w)),
  )
}

// Returns { text, dropped } or null when not worth applying. Callers still gate with
// fidelity + never-worse + recall archive.
export function relevanceFilter(text: string, query: string, opts: TransformOpts = {}): { text: string; dropped: number } | null {
  const minChars = opts.relevanceMinChars ?? 1200
  if (typeof text !== "string" || text.length < minChars) return null
  const q = terms(query || "")
  const sentences = text.split(SENTENCE_SPLIT_RE)
  if (sentences.length < 6) return null
  const kept = []
  for (const s of sentences) {
    if (SENTENCE_PRESERVE_RE.test(s)) {
      kept.push(s)
      continue
    }
    if (q.size > 0) {
      const st = terms(s)
      let hit = false
      for (const w of st)
        if (q.has(w)) {
          hit = true
          break
        }
      if (hit) {
        kept.push(s)
        continue
      }
    }
    // dropped
  }
  const out = kept.join(" ")
  if (out.length >= text.length) return null
  const savings = 1 - out.length / text.length
  if (savings < (opts.minRelevanceSavings ?? 0.3)) return null // not worth the risk
  return { text: out, dropped: sentences.length - kept.length }
}

// ---- Fuzzy near-duplicate dedup (opt-in). k-word shingles + Jaccard similarity.
export function makeShingles(text: string, k = 3): Set<string> {
  const words = String(text).split(/\s+/).filter(Boolean)
  const out = new Set<string>()
  if (words.length < k) return out
  for (let i = 0; i + k <= words.length; i++) out.add(fnv1a32(words.slice(i, i + k).join(" ")))
  return out
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1
  const [small, large] = a.size <= b.size ? [a, b] : [b, a]
  let inter = 0
  for (const x of small) if (large.has(x)) inter++
  const union = a.size + large.size - inter
  return union === 0 ? 0 : inter / union
}

export function makeFuzzyIndex(): FuzzyIndexEntry[] {
  return []
}

// Register-or-match: returns the first index whose shingles are ≥ threshold similar,
// else registers this content and returns null. Cap the index (fail-safe bound).
export function fuzzyMatchOrRegister(index: FuzzyIndexEntry[], content: string, firstIdx: number, threshold = 0.95): number | null {
  const MAX_BLOCKS = 200
  const sh = makeShingles(content)
  if (sh.size === 0) return null
  for (const entry of index) {
    if (jaccard(entry.sh, sh) >= threshold) return entry.firstIdx
  }
  if (index.length < MAX_BLOCKS) index.push({ sh, firstIdx })
  return null
}
