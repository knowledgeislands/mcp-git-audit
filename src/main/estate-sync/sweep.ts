import * as fs from 'node:fs/promises'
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
  | 'skipped'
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
  /** The hold that stops (or would stop) this repository's push, whether or not anything is held back. */
  hold?: { reason: string; source: string | undefined; match?: string }
  head: string | null
  /** For a linked worktree: the repository it belongs to (holds and the registry go by that name). */
  worktree_of?: string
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
  /** Linked worktree path to its main repository's path; those are not fetched again (the main one was). */
  worktreeOf?: ReadonlyMap<string, string>
  /** Held-push keys already reported (repo+hold+head): they stay listed in `holds` but do not wake. */
  seenHolds?: ReadonlySet<string>
  /** In-flight worktree branches seen earlier: key (repo|status|head) to the ISO time first seen. */
  inFlightSeen?: Readonly<Record<string, string>>
  /** The clock; injected by tests. */
  now?: () => Date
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

/** Hours a linked-worktree branch's state is quiet (in flight) before it becomes an attention item. */
export const QUIET_HOURS: Partial<Record<RepoStatus, number>> = { diverged: 48, branch_unpushed: 24 }

/** The in-flight identity: the repository, its state and the head. A new head restarts the clock. */
export const flightKey = (r: Pick<RepoResult, 'name' | 'status' | 'head'>): string =>
  `${r.name}|${r.status}|${r.head ?? ''}`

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

const exists = async (p: string): Promise<boolean> => {
  try {
    return (await fs.stat(p)).isDirectory()
  } catch {
    return false
  }
}

/** Sweep one repository: fetch, then fast-forward, push or report. */
export const sweepRepo = async (repoPath: string, opts: SweepOptions): Promise<RepoResult> => {
  const mainPath = opts.worktreeOf?.get(repoPath)
  /** Holds, the registry and the allow-list go by the repository's name, never a worktree's folder name. */
  const name = path.basename(mainPath ?? repoPath)
  const result: RepoResult = {
    name: mainPath === undefined ? name : `${name}:${path.basename(repoPath)}`,
    ...(mainPath === undefined ? {} : { worktree_of: name }),
    head: null,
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
  /** A linked worktree another session removed mid-sweep is skipped, never a failure. */
  const vanished = async (message: string): Promise<boolean> =>
    mainPath !== undefined && (!(await exists(repoPath)) || /not a git repository/i.test(message))
  const skipVanished = (): RepoResult => finish('skipped', 'worktree vanished during sweep')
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
    result.head = await tryGit(resolved, ['rev-parse', 'HEAD'])
    const standing = pushHold(opts.config, opts.extraHolds, name, result.dirty_count > 0)
    if (standing?.match !== undefined) result.hold = standing
    const remotes = (await git(resolved, ['remote'])).split('\n').filter((l) => l.length > 0)
    if (remotes.length === 0) return finish('no_remote', 'no remote configured')
    if (opts.fetch && !(mainPath !== undefined && opts.repoPaths.includes(mainPath))) {
      try {
        await git(resolved, ['fetch'], true)
      } catch (err) {
        /* v8 ignore next -- a worktree removed between its status and its fetch: a race the catch-all below shares, and its test covers. */
        if (await vanished(errMessage(err))) return skipVanished()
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
    const hold = standing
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
    if (await vanished(errMessage(err))) return skipVanished()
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

export interface Worktrees {
  /** Every repository to sweep: main repositories and any linked worktree whose main is not among them. */
  repoPaths: string[]
  /** Linked worktree path to its main repository's path. */
  worktreeOf: Map<string, string>
}

/**
 * Cover every linked worktree of each repository, however deep it sits, by
 * asking git (`worktree list --porcelain`) rather than walking. A worktree the
 * walk already found is attributed to its main repository, not swept twice.
 */
export const withWorktrees = async (repoPaths: readonly string[]): Promise<Worktrees> => {
  const real = async (p: string): Promise<string> => fs.realpath(p).catch(() => path.resolve(p))
  const listed = await Promise.all(
    repoPaths.map(async (repo) => {
      const out = await tryGit(repo, ['worktree', 'list', '--porcelain'])
      const entries = (out ?? '')
        .split('\n\n')
        .map((block) => block.split('\n'))
        .filter((lines) => lines.some((l) => l.startsWith('worktree ')))
        .map((lines) => ({
          path: (lines.find((l) => l.startsWith('worktree ')) as string).slice('worktree '.length),
          skip: lines.some((l) => l === 'bare' || l.startsWith('prunable'))
        }))
      return { repo, main: entries[0]?.path ?? repo, linked: entries.slice(1).filter((e) => !e.skip) }
    })
  )
  const byReal = new Map<string, string>()
  const worktreeOf = new Map<string, string>()
  const add = async (p: string, main?: string): Promise<void> => {
    const r = await real(p)
    if (byReal.has(r)) return
    byReal.set(r, p)
    // the main as the sweep holds it (not git's spelling, e.g. /private/var vs /var), so its fetch is recognised
    if (main !== undefined) worktreeOf.set(p, byReal.get(await real(main)) ?? main)
  }
  // Mains first, so a worktree the walk found is attributed rather than kept as its own.
  for (const l of listed) if ((await real(l.repo)) === (await real(l.main))) await add(l.repo)
  for (const l of listed) {
    const r = await real(l.repo)
    if (r !== (await real(l.main))) await add(l.repo, l.main)
    for (const w of l.linked) if (await exists(w.path)) await add(w.path, l.main)
  }
  return { repoPaths: [...byReal.values()].sort(), worktreeOf }
}

export interface StandingHold {
  name: string
  hold: string
  match: string
  source: string | undefined
  status: RepoStatus
  ahead: number
  head: string | null
  /** repo+hold+head: a standing held push is the same item until the head moves. */
  key: string
}

/** A linked-worktree branch that is quiet for now: normal work in progress, not yet an attention item. */
export interface InFlight {
  name: string
  status: RepoStatus
  detail: string
  /** When this state at this head was first seen. */
  since: string
  /** When it becomes an attention item if it stands unchanged. */
  quiet_until: string
  key: string
}

export interface SweepReport {
  schema: 1
  ran_at: string
  dry_run: boolean
  fetched: boolean
  exit_code: number
  outcome: 'level' | AttentionClass
  counts: Record<string, number>
  /** A held-push or standing-hold repository's wake key (repo+hold+head) is `key`; held pushes also appear here. */
  attention: { name: string; status: RepoStatus; class: AttentionClass; detail: string; key?: string }[]
  /**
   * Every repository a hold covers, including those with nothing unpushed. These
   * are information only: they never wake and never change the exit status. A
   * hold with unpushed commits behind it is also in `attention` (held_push, 12).
   */
  holds: StandingHold[]
  /**
   * Linked-worktree branches (not on a sync branch) that only diverge (48 h) or hold
   * unpushed commits (24 h) and are still inside that window. They never wake and
   * never change the exit status; past the window they are in `attention`.
   */
  in_flight: InFlight[]
  /** Every worktree-branch candidate's first-seen time, quiet or expired: persist it between runs. */
  in_flight_seen: Record<string, string>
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

export const holdKey = (r: RepoResult): string => `${r.name}|${r.hold?.reason ?? ''}|${r.head ?? ''}`

/**
 * Quiet the linked-worktree branches still inside their window: clears their
 * attention class (so they do not count towards the exit status) and returns
 * them, with the first-seen map to persist. A repository's main checkout and
 * any branch on a sync branch are never quiet.
 */
export const applyInFlight = (
  results: readonly RepoResult[],
  config: SyncConfig,
  seen: Readonly<Record<string, string>>,
  now: Date
): { inFlight: InFlight[]; seen: Record<string, string> } => {
  const inFlight: InFlight[] = []
  const next: Record<string, string> = {}
  for (const r of results) {
    const hours = QUIET_HOURS[r.status]
    if (hours === undefined || r.worktree_of === undefined || r.branch === null || config.branches.includes(r.branch)) {
      continue
    }
    const key = flightKey(r)
    const parsed = Date.parse(seen[key] ?? '')
    const since = Number.isNaN(parsed) ? now.toISOString() : (seen[key] as string)
    next[key] = since
    const until = (Number.isNaN(parsed) ? now.getTime() : parsed) + hours * 3_600_000
    if (now.getTime() >= until) continue
    r.attention = null
    inFlight.push({
      name: r.name,
      status: r.status,
      detail: r.detail,
      since,
      quiet_until: new Date(until).toISOString(),
      key
    })
  }
  return { inFlight, seen: next }
}

export const summarise = (
  results: readonly RepoResult[],
  opts: { dryRun: boolean; fetch: boolean; now?: Date; inFlight?: InFlight[]; inFlightSeen?: Record<string, string> }
): SweepReport => {
  const counts: Record<string, number> = {}
  for (const r of results) counts[r.status] = (counts[r.status] ?? 0) + 1
  const classes = new Set(results.map((r) => r.attention))
  const outcome = PRECEDENCE.find((c) => classes.has(c)) ?? 'level'
  return {
    schema: 1,
    ran_at: (opts.now ?? new Date()).toISOString(),
    dry_run: opts.dryRun,
    fetched: opts.fetch,
    exit_code: EXIT_CODES[outcome],
    outcome,
    counts,
    attention: results.flatMap((r) =>
      r.attention === null
        ? []
        : [
            {
              name: r.name,
              status: r.status,
              class: r.attention,
              detail: r.detail,
              ...(r.status === 'held' ? { key: holdKey(r) } : {})
            }
          ]
    ),
    holds: results.flatMap((r) =>
      r.hold?.match === undefined
        ? []
        : [
            {
              name: r.name,
              hold: r.hold.reason,
              match: r.hold.match,
              source: r.hold.source,
              status: r.status,
              ahead: r.ahead,
              head: r.head,
              key: holdKey(r)
            }
          ]
    ),
    in_flight: opts.inFlight ?? [],
    in_flight_seen: opts.inFlightSeen ?? {},
    dirty: results
      .filter((r) => r.dirty_count > 0)
      .map((r) => ({ name: r.name, count: r.dirty_count, files: r.dirty_files })),
    repos: [...results]
  }
}

/** Sweep every repository with at most `opts.jobs` running at once. */
export const sweepEstate = async (input: SweepOptions): Promise<SweepReport> => {
  const { repoPaths, worktreeOf } = await withWorktrees(input.repoPaths)
  // A worktree outside the walked roots is still in scope: git named it as its repository's own.
  const opts: SweepOptions = {
    ...input,
    repoPaths,
    worktreeOf,
    safeRoots: [...input.safeRoots, ...worktreeOf.keys()]
  }
  const results: RepoResult[] = new Array<RepoResult>(repoPaths.length)
  // Main repositories first: a worktree is not fetched again, so it must be read after its main one was.
  const order = repoPaths.map((_, i) => i)
  const phase = async (indices: number[]): Promise<void> => {
    let next = 0
    const worker = async (): Promise<void> => {
      for (let n = next++; n < indices.length; n = next++) {
        const i = indices[n] as number
        results[i] = await sweepRepo(repoPaths[i] as string, opts)
      }
    }
    await Promise.all(Array.from({ length: Math.max(1, opts.jobs) }, worker))
  }
  await phase(order.filter((i) => !worktreeOf.has(repoPaths[i] as string)))
  await phase(order.filter((i) => worktreeOf.has(repoPaths[i] as string)))
  // A standing held push already reported for this head stays in `holds` but no longer wakes.
  for (const r of results) {
    if (r.status === 'held' && input.seenHolds?.has(holdKey(r))) r.attention = null
  }
  const now = (input.now ?? (() => new Date()))()
  const flight = applyInFlight(results, input.config, input.inFlightSeen ?? {}, now)
  return summarise(results, {
    dryRun: opts.dryRun,
    fetch: opts.fetch,
    now,
    inFlight: flight.inFlight,
    inFlightSeen: flight.seen
  })
}
