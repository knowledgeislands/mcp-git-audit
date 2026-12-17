# Changelog

All notable changes are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

- `scripts/estate-sync.ts` (`bun run self:sync:estate`): a model-free sync sweep over the estate's repositories with a tracked allow-list and hold list, a `--dry-run`, a JSON report and an exit status that tells divergence, failed hook, held push and unreachable apart; exported as `./estate-sync`.
- `scripts/estate-precheck.ts` (`bun run self:sync:precheck`): wraps the sweep as an automation precheck, waking a person only for a new or changed divergence, failed hook, held push or unreachable repository, and once a day for a standing one.
- Multi-repository discovery and audit across configured workspace roots.
- Per-repository detail and diff inspection.
- Gated commit, fetch, pull, and push.
- Remote listing, addition, removal, and URL changes.
- Discovery of linked worktrees and other `.git` pointer files, with every `gitdir` and `commondir` target authorised against the safe roots before any `git` call; escaping or malformed metadata is reported as unsupported.
- `git_repos_audit` declares its `errors[]` entries as `{ path, message }` objects, matching what it returns.
- `git_repos_audit` reports a retained-stash count and a bounded first-level submodule summary (expected and actual commit, state, dirty flag) per repository; unavailable states are never reported as zero.
- `git_repos_audit_roots` scans and audits up to 16 roots in one read-only call, authorising every root before any is walked, removing canonical duplicates, sharing one repository limit across roots and reporting `ok`, `partial` or `error` per root.
- Changed: an unset `MCP_GIT_AUDIT_SAFE_ROOTS` defaults to `~/workspaces` rather than the whole home directory; a missing default root gives empty scans, not a startup failure.
- Changed: the parent working-tree status in `git_repos_audit` ignores submodules, so submodule changes are reported in `submodules` rather than counted as modified files.
