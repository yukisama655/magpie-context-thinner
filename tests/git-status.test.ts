// git status formatter (2026-12-08): the one command rtk compresses well and context-thinner did
// not touch at all. Every test here fails before the formatter exists.
import { test } from "bun:test"
import { formatGitStatus, formatToolOutput } from "../lib/formatters.ts"

const raw = `On branch master
Changes to be committed:
  (use "git restore --staged <file>..." to unstage)
\tnew file:   src/mod1/file2.ts
\tmodified:   src/mod0/file1.ts
\tdeleted:    src/mod3/old.ts

Changes not staged for commit:
  (use "git add <file>..." to update what will be committed)
  (use "git restore <file>..." to discard changes in working directory)
\tmodified:   src/mod2/file3.ts
\trenamed:    src/a.ts -> src/b.ts

Untracked files:
  (use "git add <file>..." to include in what will be committed)
\tsrc/mod4/file9.ts
\tsrc/mod4/file10.ts

`

test("git status: branch and every path survive, hint lines do not", () => {
  const r = formatGitStatus(raw)
  if (!r) throw new Error("formatter returned null on a normal status")
  const t = r.text
  if (!t.startsWith("* master")) throw new Error(`branch line missing: ${t.slice(0, 40)}`)
  for (const p of ["src/mod1/file2.ts", "src/mod0/file1.ts", "src/mod3/old.ts", "src/mod2/file3.ts", "src/a.ts", "src/b.ts", "src/mod4/file9.ts", "src/mod4/file10.ts"]) {
    if (!t.includes(p)) throw new Error(`path lost: ${p}`)
  }
  if (t.includes('(use "')) throw new Error("git's own hint lines were kept")
  if (typeof r.rememberHash !== "string" || r.rememberHash.length !== 8) throw new Error("no recall hash")
  if (t.length >= raw.length) throw new Error("not actually shorter")
})

test("git status: entries carry a status code, so the kind of change is not lost", () => {
  const t = formatGitStatus(raw)!.text
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  for (const [code, path] of [["A", "src/mod1/file2.ts"], ["M", "src/mod0/file1.ts"], ["D", "src/mod3/old.ts"], ["R", "src/a.ts -> src/b.ts"], ["??", "src/mod4/file9.ts"]]) {
    if (!new RegExp(`^${esc(code)}\\s+${esc(path)}$`, "m").test(t))
      throw new Error(`missing "${code} ${path}" in:\n${t}`)
  }
})

test("git status: the staged / worktree groups stay distinct", () => {
  // The defect this covers (2026-12-07): every entry was emitted as one flat list of codes, so a
  // model asked how many files were staged counted every entry (5 where the tree had 2). Even
  // correct porcelain columns were read wrong (answered 3), so the section is spelled out.
  const t = formatGitStatus(raw)!.text
  if (!/^staged:$/m.test(t)) throw new Error(`no staged group:\n${t}`)
  if (!/^worktree:$/m.test(t)) throw new Error(`no worktree group:\n${t}`)
  if (!/^untracked:$/m.test(t)) throw new Error(`no untracked group:\n${t}`)
  const stagedBlock = t.split(/^worktree:$/m)[0].split(/^staged:$/m)[1]
  const stagedLines = stagedBlock.split("\n").filter((l) => /^[A-Z]{1,2}\s+src\//.test(l))
  if (stagedLines.length !== 3) throw new Error(`staged group should hold 3 entries, got ${stagedLines.length}:\n${t}`)
  const worktreeBlock = t.split(/^worktree:$/m)[1].split(/^untracked:$/m)[0]
  if (!/^M  src\/mod2\/file3\.ts$/m.test(worktreeBlock)) throw new Error(`worktree-only change lost:\n${t}`)
  // Groups come out in git's own order, so the layout is stable across runs.
  if (!(t.indexOf("staged:") < t.indexOf("worktree:") && t.indexOf("worktree:") < t.indexOf("untracked:")))
    throw new Error(`groups out of order:\n${t}`)
})

test("git status: ahead/behind counts survive, the prose around them does not", () => {
  // Found on a real repo (2026-12-07): the formatter dropped "Your branch is ahead of
  // 'origin/main' by 3 commits", which is exactly the fact that decides whether to push.
  const aheadRaw = "On branch main\nYour branch is ahead of 'origin/main' by 3 commits.\n  (use \"git push\" to publish your local commits)\n\nChanges not staged for commit:\n" +
    Array.from({ length: 20 }, (_, i) => `\tmodified:   src/mod0/file${i}.ts`).join("\n") + "\n"
  const r = formatGitStatus(aheadRaw)!
  if (!/^\* main ahead 3$/m.test(r.text)) throw new Error(`ahead count lost:\n${r.text}`)
  const divRaw = "On branch main\nYour branch and 'origin/main' have diverged,\nand have 2 and 7 different commits each, respectively.\n\nUntracked files:\n" +
    Array.from({ length: 20 }, (_, i) => `\tsrc/mod0/file${i}.ts`).join("\n") + "\n"
  if (!/^\* main ahead 2 behind 7$/m.test(formatGitStatus(divRaw)!.text)) throw new Error("diverged counts lost")
  // A plain up-to-date branch gets no suffix at all.
  if (formatGitStatus(raw)!.text.split("\n")[0] !== "* master") throw new Error("up-to-date branch gained a suffix")
})

test("git status: a clean tree becomes one short line, not nothing", () => {
  const clean = "On branch master\nnothing to commit, working tree clean\n"
  const r = formatGitStatus(clean)
  if (!r) throw new Error("clean tree should still answer")
  if (!/^\* master/ .test(r.text)) throw new Error(`branch lost: ${r.text}`)
  if (!/clean/.test(r.text)) throw new Error(`the fact that it is clean was lost: ${r.text}`)
})

test("git status: an unknown shape is left alone", () => {
  if (formatGitStatus("hello world\nsome random text that is not a status\n") !== null) throw new Error("rewrote something it did not understand")
})

test("git status: CRLF input is handled like LF", () => {
  const crlf = raw.replace(/\n/g, "\r\n")
  const a = formatGitStatus(raw)!.text
  const b = formatGitStatus(crlf)!.text
  if (a !== b) throw new Error("CRLF and LF produced different output")
})

test("git status: no path is ever dropped, even with 60 entries", () => {
  const many = ["On branch main", "Changes not staged for commit:", '  (use "git add <file>..." to update)']
  for (let i = 0; i < 60; i++) many.push(`\tmodified:   src/deep/nested/file${i}.ts`)
  const big = many.join("\n") + "\n"
  const r = formatGitStatus(big)
  if (!r) throw new Error("null on a 60-entry status")
  for (let i = 0; i < 60; i++) if (!r.text.includes(`file${i}.ts`)) throw new Error(`dropped file${i}.ts`)
})

test("git status: the dispatcher routes a git status command to it", () => {
  const r = formatToolOutput(raw, { name: "Bash", args: JSON.stringify({ command: "git status" }) })
  if (!r) throw new Error("formatToolOutput did not route git status")
  if (!r.text.startsWith("* master")) throw new Error("routed somewhere else")
  if (!r.rememberHash) throw new Error("no recall hash from the dispatcher")
})
