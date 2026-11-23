---
description: Pull upstream/master into the deepseek-offload fork, verify it, and leave the merge ready to hand off.
argument-hint: [upstream ref, default upstream/master]
allowed-tools: Bash, Read, Edit, Write, Grep, Glob, TodoWrite
---

# /offload-pull

Merge `$1` (default `upstream/master`) into `deepseek-offload` without touching the live checkout, verify the result, and update the merge documentation. The full rationale lives in [fork/UPSTREAM-MERGE.md](../UPSTREAM-MERGE.md); this command runs it.

Work through the steps in order and stop at the first failure. Report what ran, what changed, and what still needs the owner.

## 0. Preflight

Run from the repository root.

```sh
git status --porcelain          # note anything dirty; never merge into the live checkout
git fetch upstream
git rev-parse --short upstream/master
git merge-base deepseek-offload upstream/master   # expected: the base recorded in fork/MIGRATION.md
```

If the merge base is not the recorded base, stop and report: an intermediate pull is missing.

## 1. Toolchain

The merged `package.json` declares the toolchain; the pull must run under it.

```sh
node --version      # engines.node of upstream/master, e.g. ^24.22.3 || >=26.13.1
pnpm --version      # packageManager pin of upstream/master, e.g. 11.28.5
```

A newer pnpm rewrites `package.json` and `pnpm-lock.yaml` during install. After any install, restore them with `git checkout -- package.json pnpm-lock.yaml` when they changed without a merge reason, and reinstall with the pinned version.

## 2. Dry run

```sh
tip=$(git rev-parse --short upstream/master)
git worktree add -b pull-check/$tip .worktrees/pull-check-$tip deepseek-offload
cd .worktrees/pull-check-$tip
git merge --no-edit upstream/master
git diff --name-only --diff-filter=U     # the conflict set
git merge --abort
cd -
git worktree remove --force .worktrees/pull-check-$tip
git branch -D pull-check/$tip
```

Record the conflicted files and use them to group resolution work. Keep worktrees under `.worktrees/`, which is gitignored: the host sandbox bounds writes to the workspace and `/tmp` does not survive between commands.

## 3. Real merge

```sh
tip=$(git rev-parse --short upstream/master)
git worktree add -b pull/upstream-$tip .worktrees/pull-$tip deepseek-offload
cd .worktrees/pull-$tip
pnpm install --store-dir .worktrees/.pnpm-store        # before merging: the merged tree needs new deps
git merge --no-edit upstream/master
```

Dependencies may need a second `pnpm install --store-dir .worktrees/.pnpm-store` after the merge, because the lockfile moved.

## 4. Resolve conflicts

Read [fork/MIGRATION.md](../MIGRATION.md) before resolving. Its verdicts decide every case:

- **b** — upstream owns it now. Take upstream and drop our version; delete the leftover files.
- **c** — tests, docs, or generated output. They follow the code; regenerate instead of hand-merging.
- **d** — kept core edits, re-applied at each pull. Re-apply the smallest hunk that preserves the behavior; adapt to the new upstream API rather than restating the old code.

Rules that are not negotiable: do not add a new core edit without a founder decision, do not widen an existing one, and never resolve conflicts in the live checkout `~/__projects__/deepseek-harness`.

Useful patterns from earlier pulls:

- Upstream moved a service or split a controller: port the fork behavior onto the new seam instead of restoring the old file.
- Upstream gained the capability: delete our field, rename our tests, and record the verdict change in `MIGRATION.md`.
- Generated files (catalogs, doc graphs, bundles): take upstream, then regenerate.

Commit in small steps: one commit per conflict group, one for regenerated output, one for the documentation update.

## 5. Regenerate

```sh
cd .worktrees/pull-$tip
pnpm run build:artifacts
node scripts/gen-doc-graphs.ts ...        # use the generators the merge touched; NODE_OPTIONS=--max-old-space-size=8192
```

Regenerate every generated file the conflict set touched instead of hand-merging it.

## 6. Verify

Stop at the first failure; do not proceed on a red gate.

```sh
git diff --stat upstream/master..HEAD -- . ':(exclude)fork'   # only the kept groups
pnpm install --store-dir .worktrees/.pnpm-store                # if pnpm-lock.yaml changed
pnpm run build:artifacts && pnpm run build:check
pnpm exec vitest run --config fork/vitest.config.ts            # fork suite
pnpm run verify-cordis-catalog && pnpm run verify-config-catalog && pnpm run verify-md-links
pnpm run verify-translation-pairing                            # if docs changed; use --write to re-record pairs
```

A typecheck that resolves `@deepseek-ai/*` to the live checkout means the shared `node_modules` is stale or read-only, not that the merge is wrong; use the per-package `tsc -p --noEmit`.

Compare the scope-check file count with the count recorded in `UPSTREAM-MERGE.md`. A larger number is a widened keep rule; fix it before reporting.

## 7. Update the merge documentation

All of it lives under `fork/`, so it never conflicts with a later merge.

1. `fork/MIGRATION.md` — the summary counts (`a`/`b`/`c`/`d`), any verdict change, and the new totals.
2. `fork/UPSTREAM-MERGE.md` — a new row in the history table (date, base commit, upstream tag, conflict counts, outcome), the new base in the State section, the keep-rule group count, and a note in the affected group sections.
3. Note any change that had to stay outside this repository, such as an external bridge or profile overlay, in the section that owns the capability.

## 8. Hand off

Report, do not push:

```sh
git log --oneline -1
git diff --stat HEAD^..HEAD
git status --short
```

- Leave the merge on `pull/upstream-$tip`.
- `git push` only when the owner asks; `origin` is the fork and future pulls depend on it staying predictable.
- Never restart the GUI that serves `127.0.0.1:3080`. Fast-forwarding `deepseek-offload` in the live checkout is the owner's decision, and it needs `pnpm install` afterwards.
- State which gates ran, which were skipped, and why.

Once the owner has fast-forwarded, retire the previous pull's worktree so the next run starts from one worktree:

```sh
git worktree remove .worktrees/pull-<previous-tip>
git worktree prune
```

## Failure and rollback

```sh
git merge --abort                                  # before the merge commit exists
git reset --hard <previous-tip>                    # after it, on the pull branch only
git worktree remove --force .worktrees/pull-$tip
git branch -D pull/upstream-$tip
```

Never rewrite `deepseek-offload` to recover: it is the branch future pulls merge into.
