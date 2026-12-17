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

Every linked worktree of each repository is swept as well, found with `git worktree list` at any depth rather than by the depth-limited walk, and counted once. It is named `repo:worktree`; holds and the registry go by the main repository's name; it is not fetched again. Unpushed commits on a non-`main` worktree branch are `branch_unpushed` (status 10).

## Work in flight: linked-worktree branches

Another session's branch in a linked worktree is normal work in progress, so it is quiet for a while before it asks for a person. Only a linked worktree on a branch outside `branches` (not `main`) qualifies; a repository's main checkout never does.

| State | Quiet for |
| --- | --- |
| `diverged` only (ahead and behind) | 48 hours |
| `branch_unpushed` (unpushed commits; work is safe only once on a remote) | 24 hours |

The clock runs from when that state at that head was first seen, and a change of HEAD restarts it. While quiet, the branch is listed in the report's `in_flight` array (name, status, detail, `since`, `quiet_until`, `key`), carries no attention class and does not count towards the exit status. After the window it is an ordinary attention item (10), which the precheck wakes on as new and then reminds about daily. Main-branch divergence, failed hooks (11), held pushes (12), fetch failures (13), errors and `script_error` are never quiet.

First-seen times persist in the state file, as an `in_flight` map of `repository|status|head` to an ISO time; the report's `in_flight_seen` is the map to keep. The precheck keeps it in its own `--state` (an older file without the field reads as empty) and, as that state is written on every run, a `--dry-run` precheck advances the clocks too. The sweep keeps it in its `--state` beside the held-push keys, and without `--state`, or on `--dry-run`, a branch's `since` is always now, so it stays quiet.

`--dry-run` fetches, so the counts are current, but it fast-forwards and pushes nothing; `--no-fetch` skips the fetch too.

## Configuration: the allow-list and hold list

`~/.config/ki/sync-holds.json` (`--config` to move it) holds `roots`, `repos`, `branches` and `push.allow` / `push.hold`. A hold has a `match` (a repository name with `*` and `?`), a `reason`, a `source` and optionally `when: "dirty"`. A hold wins over `allow`, and a name no `allow` pattern matches is held. A missing or invalid file stops the run: losing the holds must never mean pushing everything. A run that knows of a temporary hold passes `--hold name=reason`.

## Exit status

| Status | Meaning |
| --- | --- |
| 0 | every repository level, or only dirty files, `local_only` and no-upstream notes |
| 10 | divergence: diverged, unpushed commits off `main`, a refused fast-forward or a rejected push (a linked-worktree branch only once past its quiet window) |
| 11 | a push failed, typically a failing hook |
| 12 | a push held: unpushed commits wait behind a hold |
| 13 | a fetch failed or a repository could not be read |
| 1, 2 | internal error, usage error |

A hold with nothing unpushed is not an attention item: it is listed in the report's `holds` array (name, hold reason, `ahead`, `head` and a `key` of repo+hold+head), never wakes and never changes the exit status. A hold that does have unpushed commits behind it is in `attention` as well (12), carrying the same `key`. With `--state <file>` the keys already reported are remembered (not written on `--dry-run`), so a standing held push stays in `holds` but wakes only once per new head.

When several apply, the report's `outcome` and the status follow 11, 10, 13, 12; `attention[]` lists every one.

A linked worktree that is missing, or no longer a Git repository, when the sweep reaches it is reported as `skipped` ("worktree vanished during sweep"): it carries no attention class and never changes the exit status. A present but broken real repository still reports `error` (13).

## Waking a person only when needed: the precheck

`scripts/estate-precheck.ts` (`bun run self:sync:precheck`) wraps the sweep for an automation's precheck. It runs the sweep for real, then decides whether a person is needed. An Orca precheck continues the run on exit 0 and skips it on any other exit, error or timeout, so the wrapper's status is inverted from the sweep's:

| Status | Meaning |
| --- | --- |
| 0 | wake: something is new, its head moved, or a standing item is due its daily reminder; the summary is in `--out` |
| 3 | quiet: level, or only standing items already reported |
| 2 | usage error |

```sh
bun scripts/estate-precheck.ts --state ~/.local/state/ki/sync-precheck.json --out ~/.local/state/ki/sync-wake.json
```

An item is `repository|status|head`: the same divergence, unpushed branch, held push or failed fetch at the same head is one item, whatever the hour. It wakes when new, again when its head moves, and at most once per `--reminder-hours` (default 24) while it stands; an item that clears and returns is new. When a run wakes, every item in the summary is counted as reported. A sweep that fails outright (its exit 1 or 2) wakes once a day as `script_error`. `--dry-run` and the other sweep options pass through; the wrapper's own state file is written on every run, so test with a scratch `--state`. `--holds-file <file>` adds temporary holds (one `name=reason` per line, a missing file means none) for a repository the tracked list does not name yet: because the precheck pushes for real, a hold the run's caller knows of must be in the tracked list or this file. A quiet run writes nothing to `--out`, so the last wake's summary survives.

The summary (`schema`, `ran_at`, `wake`, `sweep_exit_code`, `outcome`, `counts`, `attention[]` with `why` new, reminder or standing, `in_flight[]`, `dirty[]`) is what the woken run reads. Give the precheck a timeout above a full sweep (a minute or more with many repositories): a timeout skips the run.
