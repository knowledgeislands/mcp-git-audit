# Sweeping an estate

`scripts/estate-sync.ts` is the model-free version of a housekeeper's sync round: it fetches every repository under the configured roots, fast-forwards `main`, pushes what is ahead unless a hold stops it, and reports what it found. It is not an MCP tool; it reuses `main/repo-audit` discovery and `main/repo-sync` pushing from a script, so it is bound by the same safe-root checks, and it needs `bun`.

```sh
bun scripts/estate-sync.ts --dry-run --json   # change nothing, print the report
bun scripts/estate-sync.ts                    # sweep for real, print a summary
```

## What it does for each repository

1. Skips a repository the KI registry marks `local_only`: no fetch, no push, no remote added.
2. Names its uncommitted files (never touches them) and `git fetch`es.
3. On a branch in `branches` (default `main`) that is only behind its upstream: `git merge --ff-only @{u}`.
4. On such a branch that is only ahead: `git push` unless a hold applies. Never forced, never `--no-verify`.
5. Anything else is reported and left alone: diverged, unpushed commits on another branch, a detached HEAD, no upstream, a failed fetch or fast-forward, a failing hook.

`--dry-run` fetches, so the counts are current, but it fast-forwards and pushes nothing; `--no-fetch` skips the fetch too.

## Configuration: the allow-list and hold list

`~/.config/ki/sync-holds.json` (`--config` to move it) holds `roots`, `repos`, `branches` and `push.allow` / `push.hold`. A hold has a `match` (a repository name with `*` and `?`), a `reason`, a `source` and optionally `when: "dirty"`. A hold wins over `allow`, and a name no `allow` pattern matches is held. A missing or invalid file stops the run: losing the holds must never mean pushing everything. A run that knows of a temporary hold passes `--hold name=reason`.

## Exit status

| Status | Meaning |
| --- | --- |
| 0 | every repository level, or only dirty files, `local_only` and no-upstream notes |
| 10 | divergence: diverged, unpushed commits off `main`, a refused fast-forward or a rejected push |
| 11 | a push failed, typically a failing hook |
| 12 | a push held: unpushed commits wait behind a hold |
| 13 | a fetch failed or a repository could not be read |
| 1, 2 | internal error, usage error |

When several apply, the report's `outcome` and the status follow 11, 10, 13, 12; `attention[]` lists every one.
