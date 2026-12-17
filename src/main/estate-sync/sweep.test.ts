import { execFile } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type SyncConfig, syncConfigSchema } from './config.js'
import {
  discoverRepos,
  EXIT_CODES,
  flightKey,
  holdKey,
  type RepoResult,
  type SweepOptions,
  sweepEstate,
  sweepRepo,
  withWorktrees
} from './sweep.js'

const execFileP = promisify(execFile)
const git = (cwd: string, ...args: string[]) =>
  execFileP('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com'
    }
  })

const ROOT = path.join(os.tmpdir(), 'mcp-git-audit-tests')
const tmp = path.join(ROOT, 'estate-sync', `run-${process.pid}`)

const config: SyncConfig = syncConfigSchema.parse({
  schema: 1,
  roots: [{ path: tmp, depth: 2 }],
  push: { hold: [{ match: 'apps-*', reason: 'a push deploys a site', source: 'standing rules' }] }
})

const opts = (over: Partial<SweepOptions> = {}): SweepOptions => ({
  config,
  repoPaths: [],
  safeRoots: [tmp],
  dryRun: false,
  fetch: true,
  jobs: 3,
  localOnly: { names: new Set(), paths: new Set() },
  extraHolds: [],
  ...over
})

const commit = async (repo: string, file: string, text = 'x\n'): Promise<void> => {
  await fs.writeFile(path.join(repo, file), text)
  await git(repo, 'add', '.')
  await git(repo, 'commit', '-q', '-m', `add ${file}`)
}

/** A clone with a bare origin, level with it. */
const make = async (name: string): Promise<{ repo: string; bare: string }> => {
  const bare = path.join(tmp, 'bare', `${name}.git`)
  const repo = path.join(tmp, name)
  await fs.mkdir(bare, { recursive: true })
  await git(bare, 'init', '-q', '--bare', '-b', 'main')
  await fs.mkdir(repo, { recursive: true })
  await git(repo, 'init', '-q', '-b', 'main')
  await git(repo, 'config', 'user.name', 'test')
  await git(repo, 'config', 'user.email', 'test@example.com')
  await commit(repo, 'README.md')
  await git(repo, 'remote', 'add', 'origin', bare)
  await git(repo, 'push', '-q', '-u', 'origin', 'main')
  return { repo, bare }
}

/** Another working copy of the same origin, one commit ahead on origin. */
const advanceOrigin = async (bare: string, name: string, file = 'other.txt', text = 'other\n'): Promise<void> => {
  const other = path.join(tmp, 'clones', `${name}-${file}`)
  await git(tmp, 'clone', '-q', bare, other)
  await git(other, 'config', 'user.name', 'test')
  await git(other, 'config', 'user.email', 'test@example.com')
  await commit(other, file, text)
  await git(other, 'push', '-q', 'origin', 'main')
}

const head = async (repo: string): Promise<string> => (await git(repo, 'rev-parse', 'HEAD')).stdout.trim()
const bareHead = async (bare: string): Promise<string> => (await git(bare, 'rev-parse', 'main')).stdout.trim()

beforeAll(async () => {
  await fs.mkdir(tmp, { recursive: true })
})
afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})

// The suites that drive real git take 30 s: the 5 s default is too tight on a loaded machine.
describe('sweepRepo', { timeout: 30_000 }, () => {
  it('reports a level repository and names its dirty files, at most ten', async () => {
    const { repo } = await make('level')
    for (let i = 0; i < 12; i++) await fs.writeFile(path.join(repo, `new-${i}.txt`), 'x')
    const r = await sweepRepo(repo, opts())
    expect(r).toMatchObject({
      status: 'level',
      attention: null,
      branch: 'main',
      upstream: 'origin/main',
      dirty_count: 12
    })
    expect(r.dirty_files).toHaveLength(10)
  })

  it('fast-forwards a repository that is behind', async () => {
    const { repo, bare } = await make('behind')
    await advanceOrigin(bare, 'behind')
    const r = await sweepRepo(repo, opts())
    expect(r).toMatchObject({ status: 'fast_forwarded', behind: 0 })
    expect(await head(repo)).toBe(await bareHead(bare))
  })

  it('changes nothing on a dry run that finds it behind', async () => {
    const { repo, bare } = await make('behind-dry')
    await advanceOrigin(bare, 'behind-dry')
    const before = await head(repo)
    const r = await sweepRepo(repo, opts({ dryRun: true }))
    expect(r).toMatchObject({ status: 'would_fast_forward', behind: 1 })
    expect(await head(repo)).toBe(before)
  })

  it('pushes stacked commits on main', async () => {
    const { repo, bare } = await make('ahead')
    await commit(repo, 'a.txt')
    const r = await sweepRepo(repo, opts())
    expect(r).toMatchObject({ status: 'pushed', ahead: 0, attention: null })
    expect(await bareHead(bare)).toBe(await head(repo))
  })

  it('pushes nothing on a dry run', async () => {
    const { repo, bare } = await make('ahead-dry')
    const before = await bareHead(bare)
    await commit(repo, 'a.txt')
    const r = await sweepRepo(repo, opts({ dryRun: true }))
    expect(r).toMatchObject({ status: 'would_push', ahead: 1 })
    expect(await bareHead(bare)).toBe(before)
  })

  it('holds an apps-* push and reports it as a held push', async () => {
    const { repo, bare } = await make('apps-site')
    const before = await bareHead(bare)
    await commit(repo, 'a.txt')
    const r = await sweepRepo(repo, opts())
    expect(r).toMatchObject({ status: 'held', attention: 'held_push', ahead: 1 })
    expect(r.hold).toEqual({ reason: 'a push deploys a site', source: 'standing rules', match: 'apps-*' })
    expect(await bareHead(bare)).toBe(before)
  })

  it('holds a push named for this run only', async () => {
    const { repo } = await make('named')
    await commit(repo, 'a.txt')
    const r = await sweepRepo(repo, opts({ extraHolds: [{ match: 'named', reason: 'waits on Kris' }] }))
    expect(r).toMatchObject({ status: 'held', detail: expect.stringContaining('waits on Kris') })
  })

  it('still fast-forwards a held repository', async () => {
    const { repo, bare } = await make('apps-behind')
    await advanceOrigin(bare, 'apps-behind')
    expect((await sweepRepo(repo, opts())).status).toBe('fast_forwarded')
  })

  it('reports divergence and touches nothing', async () => {
    const { repo, bare } = await make('diverged')
    await advanceOrigin(bare, 'diverged')
    await commit(repo, 'mine.txt')
    const before = await head(repo)
    const r = await sweepRepo(repo, opts())
    expect(r).toMatchObject({ status: 'diverged', attention: 'divergence', ahead: 1, behind: 1 })
    expect(await head(repo)).toBe(before)
  })

  it('reports unpushed commits on a branch other than main, and leaves a behind branch alone', async () => {
    const { repo, bare } = await make('branch')
    await git(repo, 'checkout', '-q', '-b', 'topic')
    await git(repo, 'push', '-q', '-u', 'origin', 'topic')
    await commit(repo, 'a.txt')
    expect(await sweepRepo(repo, opts())).toMatchObject({ status: 'branch_unpushed', attention: 'divergence' })
    await git(repo, 'reset', '-q', '--hard', 'HEAD~1')
    const other = path.join(tmp, 'clones', 'branch-topic')
    await git(tmp, 'clone', '-q', '-b', 'topic', bare, other)
    await git(other, 'config', 'user.name', 'test')
    await git(other, 'config', 'user.email', 'test@example.com')
    await commit(other, 'b.txt')
    await git(other, 'push', '-q', 'origin', 'topic')
    expect(await sweepRepo(repo, opts())).toMatchObject({ status: 'behind_off_branch', attention: null })
  })

  it('reports detached HEAD, no upstream and no remote without attention', async () => {
    const { repo } = await make('detached')
    await git(repo, 'checkout', '-q', '--detach')
    expect((await sweepRepo(repo, opts())).status).toBe('detached')
    await git(repo, 'checkout', '-q', '-b', 'loose')
    expect(await sweepRepo(repo, opts())).toMatchObject({ status: 'no_upstream', attention: null })
    await git(repo, 'remote', 'remove', 'origin')
    expect(await sweepRepo(repo, opts())).toMatchObject({ status: 'no_remote', attention: null })
  })

  it('skips a local_only repository by name or by path, without touching git', async () => {
    const { repo } = await make('apps-compass.local')
    await commit(repo, 'a.txt')
    const byName = await sweepRepo(
      repo,
      opts({ localOnly: { names: new Set(['apps-compass.local']), paths: new Set() } })
    )
    expect(byName).toMatchObject({ status: 'local_only', branch: null, attention: null })
    const byPath = await sweepRepo(repo, opts({ localOnly: { names: new Set(), paths: new Set([repo]) } }))
    expect(byPath.status).toBe('local_only')
  })

  it('reports a failed fetch as unreachable, and skips fetching when told to', async () => {
    const { repo, bare } = await make('lost-remote')
    await fs.rename(bare, `${bare}.moved`)
    const r = await sweepRepo(repo, opts())
    expect(r).toMatchObject({ status: 'fetch_failed', attention: 'unreachable' })
    expect(r.detail.length).toBeGreaterThan(0)
    expect((await sweepRepo(repo, opts({ fetch: false }))).status).toBe('level')
  })

  it('reports a fast-forward that git refuses', async () => {
    const { repo, bare } = await make('ff-refused')
    await advanceOrigin(bare, 'ff-refused', 'clash.txt', 'theirs\n')
    await fs.writeFile(path.join(repo, 'clash.txt'), 'mine\n')
    const r = await sweepRepo(repo, opts())
    expect(r).toMatchObject({ status: 'ff_failed', attention: 'divergence', dirty_count: 1 })
  })

  it('reports an upstream that does not carry the branch name', async () => {
    const { repo } = await make('odd')
    await git(repo, 'push', '-q', 'origin', 'main:other')
    await git(repo, 'branch', '-q', '--set-upstream-to=origin/other')
    await commit(repo, 'a.txt')
    expect(await sweepRepo(repo, opts())).toMatchObject({ status: 'odd_upstream', attention: 'divergence' })
  })

  it('reports a push the remote rejects as divergence', async () => {
    const { repo, bare } = await make('stale')
    await commit(repo, 'a.txt')
    await advanceOrigin(bare, 'stale')
    const r = await sweepRepo(repo, opts({ fetch: false }))
    expect(r).toMatchObject({ status: 'push_rejected', attention: 'divergence' })
  })

  it('reports a failing pre-push hook as a failed hook and never skips it', async () => {
    const { repo, bare } = await make('hooked')
    const hook = path.join(repo, '.git', 'hooks', 'pre-push')
    await fs.writeFile(hook, '#!/bin/sh\necho "lint failed" >&2\nexit 1\n', { mode: 0o755 })
    const before = await bareHead(bare)
    await commit(repo, 'a.txt')
    const r = await sweepRepo(repo, opts())
    expect(r).toMatchObject({ status: 'push_failed', attention: 'failed_hook' })
    expect(r.detail).toContain('failed to push')
    expect(await bareHead(bare)).toBe(before)
  })

  it('reports a repository outside the safe roots as an error', async () => {
    const r = await sweepRepo(path.join(ROOT, 'elsewhere'), opts())
    expect(r).toMatchObject({ status: 'error', attention: 'unreachable' })
  })
})

describe('discoverRepos', () => {
  it('walks the roots, adds named repositories, deduplicates and sorts', async () => {
    const { repo } = await make('walked')
    const found = await discoverRepos([{ path: tmp, depth: 1 }], [repo, path.join(tmp, 'extra')])
    expect(found).toContain(repo)
    expect(found).toContain(path.join(tmp, 'extra'))
    expect(found.filter((p) => p === repo)).toHaveLength(1)
    expect(found).toEqual([...found].sort())
  })
})

describe('sweepEstate', { timeout: 30_000 }, () => {
  it('walks every repository and exits 0 when all are level', async () => {
    const a = await make('est-a')
    const b = await make('est-b')
    const report = await sweepEstate(opts({ repoPaths: [a.repo, b.repo], jobs: 1 }))
    expect(report).toMatchObject({ outcome: 'level', exit_code: EXIT_CODES.level, counts: { level: 2 }, attention: [] })
    expect(report.repos.map((r) => r.name)).toEqual(['est-a', 'est-b'])
  })

  it('lists dirty repositories without raising attention', async () => {
    const a = await make('est-dirty')
    await fs.writeFile(path.join(a.repo, 'x.txt'), 'x')
    const report = await sweepEstate(opts({ repoPaths: [a.repo] }))
    expect(report.exit_code).toBe(0)
    expect(report.dirty).toEqual([{ name: 'est-dirty', count: 1, files: ['x.txt'] }])
  })

  it('exits 12 for a held push, 10 for divergence, 13 for an unreachable repository, 11 for a failed hook', async () => {
    const held = await make('apps-held')
    await commit(held.repo, 'a.txt')
    const diverged = await make('est-diverged')
    await advanceOrigin(diverged.bare, 'est-diverged')
    await commit(diverged.repo, 'm.txt')
    const lost = await make('est-lost')
    await fs.rename(lost.bare, `${lost.bare}.moved`)
    const hooked = await make('est-hooked')
    await fs.writeFile(path.join(hooked.repo, '.git', 'hooks', 'pre-push'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    await commit(hooked.repo, 'h.txt')

    const run = async (...repoPaths: string[]) => sweepEstate(opts({ repoPaths, dryRun: true }))
    expect((await run(held.repo)).exit_code).toBe(12)
    expect((await run(held.repo, diverged.repo)).exit_code).toBe(10)
    expect((await run(held.repo, lost.repo)).exit_code).toBe(13)
    expect((await run(held.repo, lost.repo, diverged.repo)).outcome).toBe('divergence')
    const all = await sweepEstate(opts({ repoPaths: [held.repo, diverged.repo, lost.repo, hooked.repo] }))
    expect(all).toMatchObject({ outcome: 'failed_hook', exit_code: 11 })
    expect(all.attention.map((a) => a.class).sort()).toEqual(['divergence', 'failed_hook', 'held_push', 'unreachable'])
  })
})

describe('linked worktrees', { timeout: 30_000 }, () => {
  it('sweeps a linked worktree outside the walked depth; unpushed commits there are quiet for 24 hours, then attention', async () => {
    const { repo } = await make('wt-main')
    const deep = path.join(tmp, 'deep', 'er', 'than', 'the', 'walk', 'chrome')
    await fs.mkdir(path.dirname(deep), { recursive: true })
    await git(repo, 'worktree', 'add', '-q', '-b', 'wayland/chrome', deep)
    await git(deep, 'push', '-q', '-u', 'origin', 'wayland/chrome')
    await commit(deep, 'wip.txt')
    await fs.writeFile(path.join(deep, 'dirty.txt'), 'x')
    const t0 = new Date('2026-12-11T10:00:00Z')
    const first = await sweepEstate(opts({ repoPaths: [repo], dryRun: true, now: () => t0 }))
    expect(first.repos.map((r) => r.name).sort()).toEqual(['wt-main', 'wt-main:chrome'])
    expect(first.repos.find((r) => r.name === 'wt-main:chrome')).toMatchObject({
      status: 'branch_unpushed',
      attention: null,
      worktree_of: 'wt-main',
      dirty_count: 1
    })
    expect(first.attention).toEqual([])
    expect(first.exit_code).toBe(0)
    expect(first.in_flight).toEqual([
      expect.objectContaining({
        name: 'wt-main:chrome',
        status: 'branch_unpushed',
        since: t0.toISOString(),
        quiet_until: '2026-12-12T10:00:00.000Z'
      })
    ])
    const seen = first.in_flight_seen
    const at = (iso: string) => opts({ repoPaths: [repo], dryRun: true, inFlightSeen: seen, now: () => new Date(iso) })
    const later = await sweepEstate(at('2026-12-12T09:59:00Z'))
    expect(later.exit_code).toBe(0)
    expect(later.in_flight[0]?.since).toBe(t0.toISOString())
    const due = await sweepEstate(at('2026-12-12T10:00:00Z'))
    expect(due.exit_code).toBe(10)
    expect(due.in_flight).toEqual([])
    expect(due.attention.map((a) => a.name)).toEqual(['wt-main:chrome'])
    expect(due.in_flight_seen).toEqual(seen)
    // a new head restarts the clock
    await commit(deep, 'more.txt')
    const moved = await sweepEstate(at('2026-12-12T11:00:00Z'))
    expect(moved.exit_code).toBe(0)
    expect(moved.in_flight[0]?.since).toBe('2026-12-12T11:00:00.000Z')
  })

  it('keeps a linked-worktree branch that only diverges quiet for 48 hours, then attention', async () => {
    const { repo, bare } = await make('wt-div')
    const wt = path.join(tmp, 'wt-div-side')
    await git(repo, 'worktree', 'add', '-q', '-b', 'side', wt, 'origin/main')
    await git(wt, 'push', '-q', '-u', 'origin', 'side')
    await commit(wt, 'mine.txt')
    const other = path.join(tmp, 'clones', 'wt-div-side')
    await git(tmp, 'clone', '-q', '-b', 'side', bare, other)
    await git(other, 'config', 'user.name', 'test')
    await git(other, 'config', 'user.email', 'test@example.com')
    await commit(other, 'theirs.txt')
    await git(other, 'push', '-q', 'origin', 'side')
    const t0 = new Date('2026-12-11T10:00:00Z')
    const first = await sweepEstate(opts({ repoPaths: [repo], dryRun: true, now: () => t0 }))
    expect(first.repos.find((r) => r.name === 'wt-div:wt-div-side')?.status).toBe('diverged')
    expect(first.attention).toEqual([])
    expect(first.in_flight.map((f) => f.status)).toEqual(['diverged'])
    const seen = first.in_flight_seen
    const at = (iso: string) => opts({ repoPaths: [repo], dryRun: true, inFlightSeen: seen, now: () => new Date(iso) })
    expect((await sweepEstate(at('2026-12-13T09:59:00Z'))).exit_code).toBe(0)
    const due = await sweepEstate(at('2026-12-13T10:00:00Z'))
    expect(due.exit_code).toBe(10)
    expect(due.attention[0]).toMatchObject({ name: 'wt-div:wt-div-side', status: 'diverged' })
  })

  it('never quiets a main checkout, whatever its branch', async () => {
    const { repo } = await make('wt-mainline')
    await git(repo, 'checkout', '-q', '-b', 'side')
    await git(repo, 'push', '-q', '-u', 'origin', 'side')
    await commit(repo, 'a.txt')
    const report = await sweepEstate(opts({ repoPaths: [repo], dryRun: true }))
    expect(report.exit_code).toBe(10)
    expect(report.in_flight).toEqual([])
    expect(report.in_flight_seen).toEqual({})
  })

  it('keys an in-flight item by repository, status and head', () => {
    expect(flightKey({ name: 'r:w', status: 'diverged', head: 'abc' })).toBe('r:w|diverged|abc')
    expect(flightKey({ name: 'r:w', status: 'diverged', head: null })).toBe('r:w|diverged|')
  })

  it('does not sweep a worktree twice when the walk found it too, and holds go by the main name', async () => {
    const { repo } = await make('apps-wt-held')
    const sibling = path.join(tmp, 'apps-wt-held-sibling')
    await git(repo, 'worktree', 'add', '-q', '-b', 'topic', sibling)
    const report = await sweepEstate(opts({ repoPaths: [repo, sibling] }))
    expect(report.repos.map((r) => r.name).sort()).toEqual(['apps-wt-held', 'apps-wt-held:apps-wt-held-sibling'])
    expect(report.repos.every((r) => r.hold?.match === 'apps-*')).toBe(true)
  })
})

describe('standing holds', { timeout: 30_000 }, () => {
  it('lists a hold with nothing unpushed under holds, never in attention, and leaves the exit status alone', async () => {
    const { repo } = await make('apps-standing')
    const report = await sweepEstate(opts({ repoPaths: [repo] }))
    expect(report).toMatchObject({ outcome: 'level', exit_code: 0, attention: [] })
    expect(report.holds).toHaveLength(1)
    expect(report.holds[0]).toMatchObject({ name: 'apps-standing', ahead: 0, status: 'level', match: 'apps-*' })
    const extra = await make('est-extra-held')
    const viaFlag = await sweepEstate(
      opts({ repoPaths: [extra.repo], extraHolds: [{ match: 'est-extra-held', reason: 'PUB-REWRITE' }] })
    )
    expect(viaFlag).toMatchObject({ exit_code: 0, attention: [] })
    expect(viaFlag.holds[0]).toMatchObject({ hold: 'PUB-REWRITE', ahead: 0 })
  })

  it('wakes once per head: a held push already seen stays in holds but not in attention', async () => {
    const { repo } = await make('apps-seen')
    await commit(repo, 'a.txt')
    const first = await sweepEstate(opts({ repoPaths: [repo], dryRun: true }))
    expect(first.exit_code).toBe(12)
    const key = first.attention[0]?.key as string
    expect(key).toContain(await head(repo))
    const again = await sweepEstate(opts({ repoPaths: [repo], dryRun: true, seenHolds: new Set([key]) }))
    expect(again).toMatchObject({ exit_code: 0, attention: [] })
    expect(again.holds[0]?.ahead).toBe(1)
    await commit(repo, 'b.txt')
    const moved = await sweepEstate(opts({ repoPaths: [repo], dryRun: true, seenHolds: new Set([key]) }))
    expect(moved.exit_code).toBe(12)
  })
})

describe('worktree churn', { timeout: 30_000 }, () => {
  it('skips a linked worktree that vanished or is no longer a repository, and still fails a broken real repository', async () => {
    const { repo } = await make('wt-churn-main')
    const gone = path.join(tmp, 'wt-churn-gone')
    const hollow = path.join(tmp, 'wt-churn-hollow')
    await fs.mkdir(hollow, { recursive: true })
    const worktreeOf = new Map([
      [gone, repo],
      [hollow, repo]
    ])
    for (const wt of [gone, hollow]) {
      const r = await sweepRepo(wt, opts({ worktreeOf, safeRoots: [tmp, wt] }))
      expect(r).toMatchObject({ status: 'skipped', attention: null, detail: 'worktree vanished during sweep' })
    }
    // A present but broken real repository (no worktree) still fails as before.
    const broken = path.join(tmp, 'wt-churn-broken')
    await fs.mkdir(broken, { recursive: true })
    const failed = await sweepRepo(broken, opts({ safeRoots: [tmp, broken] }))
    expect(failed).toMatchObject({ status: 'error', attention: 'unreachable' })
    const report = await sweepEstate(opts({ repoPaths: [repo] }))
    expect(report.exit_code).toBe(0)
  })

  it('keeps a missing path or a plain folder as itself, and attributes a lone linked worktree to its main', async () => {
    const missing = path.join(tmp, 'wt-list-missing')
    const plain = path.join(tmp, 'wt-list-plain')
    await fs.mkdir(plain, { recursive: true })
    const bare = await withWorktrees([missing, plain])
    expect(bare.repoPaths).toEqual([missing, plain].sort())
    expect(bare.worktreeOf.size).toBe(0)
    const { repo } = await make('wt-list-main')
    const wt = path.join(tmp, 'wt-list-linked')
    await git(repo, 'worktree', 'add', '-q', '-b', 'linked', wt)
    // a locked worktree whose folder is gone is listed, not prunable, and skipped
    const lost = path.join(tmp, 'wt-list-lost')
    await git(repo, 'worktree', 'add', '-q', '-b', 'lost', lost)
    await git(repo, 'worktree', 'lock', lost)
    await fs.rm(lost, { recursive: true, force: true })
    const lone = await withWorktrees([wt])
    expect(lone.repoPaths).toEqual([wt])
    expect(await fs.realpath(lone.worktreeOf.get(wt) as string)).toBe(await fs.realpath(repo))
    const both = await withWorktrees([repo])
    expect(both.repoPaths.map((p) => path.basename(p)).sort()).toEqual(['wt-list-linked', 'wt-list-main'])
  })

  it('keys a held push by repository, hold reason and head, empty where absent', () => {
    const r = { name: 'r', head: null } as RepoResult
    expect(holdKey(r)).toBe('r||')
    expect(holdKey({ ...r, head: 'abc', hold: { match: 'r', reason: 'why' } } as RepoResult)).toBe('r|why|abc')
  })
})
