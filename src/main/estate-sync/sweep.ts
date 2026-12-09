import * as path from 'node:path'
import { errMessage } from '../../utils/errors.js'
import { GIT_LOCAL_TIMEOUT_MS, GIT_NETWORK_TIMEOUT_MS, runGitCapture } from '../../utils/git-exec.js'
import { expandHome, resolveAgainstSafeRoots } from '../../utils/paths.js'
import { findRepos } from '../repo-audit/scan.js'
import { pushRepo } from '../repo-sync/index.js'
import { pushHold, type SyncConfig } from './config.js'

export type RepoStatus =
  | 'level'
  | 'fast_forwarded'
  | 'would_fast_forward'
  | 'pushed'
  | 'would_push'
  | 'held'
  | 'diverged'
  | 'branch_unpushed'
  | 'odd_upstream'
  | 'ff_failed'
  | 'push_rejected'
  | 'push_failed'
  | 'fetch_failed'
  | 'behind_off_branch'
  | 'no_upstream'
  | 'detached'
  | 'no_remote'
  | 'local_only'
  | 'error'

/** What wakes Hob Sol: the four classes the exit status tells apart. */
export type AttentionClass = 'divergence' | 'failed_hook' | 'held_push' | 'unreachable'

export interface RepoResult {
  name: string
  path: string
  branch: string | null
  upstream: string | null
  ahead: number
  behind: number
  dirty_count: number
  dirty_files: string[]
  status: RepoStatus
  attention: AttentionClass | null
  detail: string
  hold?: { reason: string; source: string | undefined }
}

export interface SweepOptions {
  config: SyncConfig
  /** Absolute repository paths found by the walk or named outright. */
  repoPaths: readonly string[]
  safeRoots: readonly string[]
  dryRun: boolean
  fetch: boolean
  jobs: number
  localOnly: { names: ReadonlySet<string>; paths: ReadonlySet<string> }
  extraHolds: readonly { match: string; reason: string }[]
}

const ATTENTION: Partial<Record<RepoStatus, AttentionClass>> = {
  diverged: 'divergence',
  branch_unpushed: 'divergence',
  odd_upstream: 'divergence',
  ff_failed: 'divergence',
  push_rejected: 'divergence',
  push_failed: 'failed_hook',
  held: 'held_push',
  fetch_failed: 'unreachable',
  error: 'unreachable'
}

const MAX_DIRTY_FILES = 10

/** The last two non-empty lines of a git error: git's own verdict, not the echoed command. */
const tail = (message: string): string =>
  message
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .slice(-2)
    .join(' | ')

const git = async (repo: string, args: string[], network = false): Promise<string> =>
  (await runGitCapture(repo, args, network ? GIT_NETWORK_TIMEOUT_MS : GIT_LOCAL_TIMEOUT_MS)).stdout

const tryGit = async (repo: string, args: string[]): Promise<string | null> => {
  try {
    return (await git(repo, args)).trim()
  } catch {
    return null
  }
}

/** Sweep one repository: fetch, then fast-forward, push or report. */
export const sweepRepo = async (repoPath: string, opts: SweepOptions): Promise<RepoResult> => {
  const name = path.basename(repoPath)
  const result: RepoResult = {
    name,
    path: repoPath,
    branch: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    dirty_count: 0,
    dirty_files: [],
    status: 'error',
    attention: null,
    detail: ''
  }
  const finish = (status: RepoStatus, detail: string): RepoResult => {
    result.status = status
    result.detail = detail
    result.attention = ATTENTION[status] ?? null
    return result
  }
  try {
    const resolved = await resolveAgainstSafeRoots(repoPath, opts.safeRoots)
    if (
      opts.localOnly.names.has(name) ||
      opts.localOnly.paths.has(path.normalize(repoPath)) ||
      opts.localOnly.paths.has(resolved)
    ) {
      return finish('local_only', 'registry marks it local_only: never pushed, no remote added')
    }
    const status = (await git(resolved, ['status', '--porcelain'])).split('\n').filter((l) => l.length > 0)
    result.dirty_count = status.length
    result.dirty_files = status.slice(0, MAX_DIRTY_FILES).map((l) => l.slice(3))
    const remotes = (await git(resolved, ['remote'])).split('\n').filter((l) => l.length > 0)
    if (remotes.length === 0) return finish('no_remote', 'no remote configured')
    if (opts.fetch) {
      try {
        await git(resolved, ['fetch'], true)
      } catch (err) {
        return finish('fetch_failed', tail(errMessage(err)))
      }
    }
    const branch = await tryGit(resolved, ['symbolic-ref', '--short', '-q', 'HEAD'])
    if (branch === null) return finish('detached', 'detached HEAD: left alone')
    result.branch = branch
    const upstream = await tryGit(resolved, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
    if (upstream === null) return finish('no_upstream', `${branch} has no upstream`)
    result.upstream = upstream
    const counts = (await git(resolved, ['rev-list', '--left-right', '--count', 'HEAD...@{u}'])).trim().split(/\s+/)
    result.ahead = Number(counts[0])
    result.behind = Number(counts[1])
    const onSyncBranch = opts.config.branches.includes(branch)
    if (result.ahead === 0 && result.behind === 0) return finish('level', 'level with upstream')
    if (result.ahead > 0 && result.behind > 0) {
      return finish('diverged', `${branch} is ${result.ahead} ahead and ${result.behind} behind ${upstream}`)
    }
    if (result.behind > 0) {
      if (!onSyncBranch)
        return finish(
          'behind_off_branch',
          `${branch} is ${result.behind} behind ${upstream}; left alone off the sync branch`
        )
      if (opts.dryRun) return finish('would_fast_forward', `would fast-forward ${result.behind} commits`)
      try {
        await git(resolved, ['merge', '--ff-only', '@{u}'])
      } catch (err) {
        return finish('ff_failed', tail(errMessage(err)))
      }
      result.behind = 0
      return finish('fast_forwarded', 'fast-forwarded to upstream')
    }
    // Ahead only.
    if (!onSyncBranch)
      return finish('branch_unpushed', `${branch} holds ${result.ahead} unpushed commits off the sync branch`)
    const hold = pushHold(opts.config, opts.extraHolds, name, result.dirty_count > 0)
    if (hold !== null) {
      result.hold = hold
      return finish('held', `${result.ahead} unpushed commits held: ${hold.reason}`)
    }
    if (!upstream.endsWith(`/${branch}`)) {
      return finish('odd_upstream', `upstream ${upstream} does not carry the branch's own name`)
    }
    if (opts.dryRun) return finish('would_push', `would push ${result.ahead} commits`)
    try {
      await pushRepo(opts.safeRoots, resolved, {
        remote: upstream.slice(0, -(branch.length + 1)),
        branch,
        force_mode: 'none',
        set_upstream: false,
        tags: false,
        delete: false,
        dry_run: false
      })
    } catch (err) {
      const message = errMessage(err)
      return finish(
        /\[rejected\]|non-fast-forward|fetch first/i.test(message) ? 'push_rejected' : 'push_failed',
        tail(message)
      )
    }
    const pushed = result.ahead
    result.ahead = 0
    return finish('pushed', `pushed ${pushed} commits`)
  } catch (err) {
    return finish('error', errMessage(err))
  }
}

/** Repositories under each configured root, plus the named ones, deduplicated and sorted. */
export const discoverRepos = async (
  roots: readonly { path: string; depth: number }[],
  repos: readonly string[]
): Promise<string[]> => {
  const found = new Set<string>(repos.map((r) => path.resolve(expandHome(r))))
  for (const root of roots) {
    for (const repo of await findRepos(path.resolve(expandHome(root.path)), root.depth)) found.add(repo)
  }
  return [...found].sort()
}

export interface SweepReport {
  schema: 1
  ran_at: string
  dry_run: boolean
  fetched: boolean
  exit_code: number
  outcome: 'level' | AttentionClass
  counts: Record<string, number>
  attention: { name: string; status: RepoStatus; class: AttentionClass; detail: string }[]
  dirty: { name: string; count: number; files: string[] }[]
  repos: RepoResult[]
}

/** Exit statuses: 0 all level, 10 divergence, 11 failed hook, 12 held push, 13 a fetch failed or a repository could not be read. */
export const EXIT_CODES: Record<'level' | AttentionClass, number> = {
  level: 0,
  divergence: 10,
  failed_hook: 11,
  held_push: 12,
  unreachable: 13
}

const PRECEDENCE: AttentionClass[] = ['failed_hook', 'divergence', 'unreachable', 'held_push']

export const summarise = (results: readonly RepoResult[], opts: { dryRun: boolean; fetch: boolean }): SweepReport => {
  const counts: Record<string, number> = {}
  for (const r of results) counts[r.status] = (counts[r.status] ?? 0) + 1
  const classes = new Set(results.map((r) => r.attention))
  const outcome = PRECEDENCE.find((c) => classes.has(c)) ?? 'level'
  return {
    schema: 1,
    ran_at: new Date().toISOString(),
    dry_run: opts.dryRun,
    fetched: opts.fetch,
    exit_code: EXIT_CODES[outcome],
    outcome,
    counts,
    attention: results.flatMap((r) =>
      r.attention === null ? [] : [{ name: r.name, status: r.status, class: r.attention, detail: r.detail }]
    ),
    dirty: results
      .filter((r) => r.dirty_count > 0)
      .map((r) => ({ name: r.name, count: r.dirty_count, files: r.dirty_files })),
    repos: [...results]
  }
}

/** Sweep every repository with at most `opts.jobs` running at once. */
export const sweepEstate = async (opts: SweepOptions): Promise<SweepReport> => {
  const results: RepoResult[] = new Array<RepoResult>(opts.repoPaths.length)
  let next = 0
  const worker = async (): Promise<void> => {
    for (let i = next++; i < opts.repoPaths.length; i = next++) {
      results[i] = await sweepRepo(opts.repoPaths[i] as string, opts)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, opts.jobs) }, worker))
  return summarise(results, { dryRun: opts.dryRun, fetch: opts.fetch })
}
