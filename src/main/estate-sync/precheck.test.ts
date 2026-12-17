import { execFile } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { decide, itemKey, PRECHECK_USAGE, runPrecheck } from './precheck.js'
import { type RepoResult, type SweepReport, summarise } from './sweep.js'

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

const tmp = path.join(os.tmpdir(), 'mcp-git-audit-tests', 'estate-precheck', `run-${process.pid}`)
const estate = path.join(tmp, 'estate')
const configFile = path.join(tmp, 'sync-holds.json')
const registry = path.join(tmp, 'registry.toml')
let n = 0

const makeRepo = async (name: string): Promise<string> => {
  const repo = path.join(estate, 'group', name)
  await fs.mkdir(repo, { recursive: true })
  await git(repo, 'init', '-q', '-b', 'main')
  await git(repo, 'config', 'user.name', 'test')
  await git(repo, 'config', 'user.email', 'test@example.com')
  await fs.writeFile(path.join(repo, 'f.txt'), 'x')
  await git(repo, 'add', '.')
  await git(repo, 'commit', '-q', '-m', 'init')
  const bare = path.join(tmp, 'bare', `${name}.git`)
  await fs.mkdir(bare, { recursive: true })
  await git(bare, 'init', '-q', '--bare', '-b', 'main')
  await git(repo, 'remote', 'add', 'origin', bare)
  await git(repo, 'push', '-q', '-u', 'origin', 'main')
  return repo
}

const commit = async (repo: string, file: string): Promise<void> => {
  await fs.writeFile(path.join(repo, file), String(n++))
  await git(repo, 'add', '.')
  await git(repo, 'commit', '-q', '-m', file)
}

beforeAll(async () => {
  await fs.mkdir(estate, { recursive: true })
  await fs.writeFile(
    configFile,
    JSON.stringify({
      schema: 1,
      roots: [{ path: estate, depth: 2 }],
      push: { hold: [{ match: 'apps-*', reason: 'deploys' }] }
    })
  )
  await fs.writeFile(registry, '')
})
afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})

const args = (state: string, out: string, ...more: string[]) => [
  '--state',
  state,
  '--out',
  out,
  '--config',
  configFile,
  '--registry',
  registry,
  ...more
]

const call = async (argv: string[], at?: string) => {
  let out = ''
  let err = ''
  const code = await runPrecheck(
    argv,
    (s) => {
      out += s
    },
    (s) => {
      err += s
    },
    at === undefined ? undefined : () => new Date(at)
  )
  return { code, out, err }
}

// Real git across a scratch estate: the 5 s default is too tight on a loaded machine.
describe('runPrecheck on a scratch estate', { timeout: 30_000 }, () => {
  it('stays quiet on a level estate and writes no summary', async () => {
    const state = path.join(tmp, 'level-state.json')
    const out = path.join(tmp, 'level-out.json')
    await makeRepo('tools-level')
    const r = await call(args(state, out))
    expect(r.code).toBe(3)
    expect(r.out).toContain('quiet (level)')
    await expect(fs.stat(out)).rejects.toThrow()
  })

  it('wakes once on a standing divergence, then stays quiet until the reminder is due, a new head or its return', async () => {
    const state = path.join(tmp, 'div-state.json')
    const out = path.join(tmp, 'div-out.json')
    const repo = path.join(estate, 'group', 'tools-level')
    await git(repo, 'checkout', '-q', '-b', 'side')
    await git(repo, 'push', '-q', '-u', 'origin', 'side')
    await commit(repo, 'a.txt')
    const first = await call(args(state, out), '2026-12-11T10:00:00Z')
    expect(first.code).toBe(0)
    const summary = JSON.parse(await fs.readFile(out, 'utf8'))
    expect(summary.wake).toBe(true)
    expect(summary.attention[0]).toMatchObject({ name: 'tools-level', status: 'branch_unpushed', why: 'new' })
    // identical an hour later: quiet
    expect((await call(args(state, out), '2026-12-11T11:00:00Z')).code).toBe(3)
    // a new head: wakes again
    await commit(repo, 'b.txt')
    const moved = await call(args(state, out), '2026-12-11T12:00:00Z')
    expect(moved.code).toBe(0)
    // standing again, 23 hours on: quiet; 24 hours on: a reminder
    expect((await call(args(state, out), '2026-12-12T11:00:00Z')).code).toBe(3)
    const due = await call(args(state, out), '2026-12-12T12:00:00Z')
    expect(due.code).toBe(0)
    expect(JSON.parse(await fs.readFile(out, 'utf8')).attention[0].why).toBe('reminder')
    // fixed, then it comes back: new again
    await git(repo, 'checkout', '-q', 'main')
    await git(repo, 'branch', '-q', '-D', 'side')
    await git(repo, 'push', '-q', 'origin', '--delete', 'side')
    expect((await call(args(state, out), '2026-12-12T13:00:00Z')).code).toBe(3)
    expect(JSON.parse(await fs.readFile(state, 'utf8')).items).toEqual({})
  })

  it('keeps a linked-worktree branch quiet across runs, then wakes as new after 24 hours; the state is backward compatible', async () => {
    const state = path.join(tmp, 'wt-state.json')
    const out = path.join(tmp, 'wt-out.json')
    const repo = await makeRepo('tools-flight')
    const wt = path.join(tmp, 'tools-flight-wt')
    await git(repo, 'worktree', 'add', '-q', '-b', 'wip', wt)
    await git(wt, 'push', '-q', '-u', 'origin', 'wip')
    await commit(wt, 'w.txt')
    // an older state file, with no in_flight field, is read as it was
    await fs.writeFile(state, JSON.stringify({ schema: 1, items: {} }))
    const first = await call(args(state, out, '--dry-run'), '2026-12-11T10:00:00Z')
    expect(first.code).toBe(3)
    expect(first.out).toContain('1 in flight')
    await expect(fs.stat(out)).rejects.toThrow()
    const written = JSON.parse(await fs.readFile(state, 'utf8'))
    expect(Object.values(written.in_flight)).toEqual(['2026-12-11T10:00:00.000Z'])
    expect((await call(args(state, out, '--dry-run'), '2026-12-12T09:59:00Z')).code).toBe(3)
    const due = await call(args(state, out, '--dry-run'), '2026-12-12T10:00:00Z')
    expect(due.code).toBe(0)
    const summary = JSON.parse(await fs.readFile(out, 'utf8'))
    expect(summary.in_flight).toEqual([])
    expect(summary.attention).toEqual([expect.objectContaining({ name: 'tools-flight:tools-flight-wt', why: 'new' })])
    // the clock is kept, and the item then stands
    expect(Object.values(JSON.parse(await fs.readFile(state, 'utf8')).in_flight)).toEqual(['2026-12-11T10:00:00.000Z'])
    expect((await call(args(state, out, '--dry-run'), '2026-12-12T11:00:00Z')).code).toBe(3)
    await git(repo, 'worktree', 'remove', '--force', wt)
  })

  it('does not push on --dry-run but still wakes on a held push, once', async () => {
    const state = path.join(tmp, 'held-state.json')
    const out = path.join(tmp, 'held-out.json')
    const site = await makeRepo('apps-site')
    await commit(site, 'c.txt')
    expect((await call(args(state, out, '--dry-run'))).code).toBe(0)
    expect(JSON.parse(await fs.readFile(out, 'utf8')).outcome).toBe('held_push')
    expect((await call(args(state, out, '--dry-run'))).code).toBe(3)
  })

  it('applies temporary holds from a file, so the push is held rather than made', async () => {
    const state = path.join(tmp, 'hf-state.json')
    const out = path.join(tmp, 'hf-out.json')
    const holds = path.join(tmp, 'holds.txt')
    const repo = await makeRepo('tools-held-by-file')
    await commit(repo, 'h.txt')
    await fs.writeFile(holds, '# comment\ntools-held-by-file=named by an open item\n')
    const r = await call(args(state, out, '--holds-file', holds))
    expect(r.code).toBe(0)
    const items = JSON.parse(await fs.readFile(out, 'utf8')).attention as { name: string; status: string }[]
    expect(items.find((i) => i.name === 'tools-held-by-file')).toMatchObject({ status: 'held' })
    const { stdout } = await git(repo, 'status', '-sb')
    expect(stdout).toContain('[ahead 1]')
    await call(args(state, out, '--holds-file', path.join(tmp, 'nope.txt')))
    expect((await git(repo, 'status', '-sb')).stdout).not.toContain('ahead')
  })

  it('wakes once a day when the sweep itself cannot run', async () => {
    const state = path.join(tmp, 'err-state.json')
    const out = path.join(tmp, 'err-out.json')
    const bad = ['--state', state, '--out', out, '--reminder-hours', '24', '--config', path.join(tmp, 'missing.json')]
    // a state file without items is read as empty
    await fs.writeFile(state, JSON.stringify({ schema: 1 }))
    expect((await call(bad, '2026-12-11T10:00:00Z')).code).toBe(0)
    const summary = JSON.parse(await fs.readFile(out, 'utf8'))
    expect(summary).toMatchObject({ outcome: 'script_error', sweep_exit_code: 1 })
    expect((await call(bad, '2026-12-11T11:00:00Z')).code).toBe(3)
    expect((await call(bad, '2026-12-12T10:00:00Z')).code).toBe(0)
  })

  it('rejects a missing --state, --json and a bad value; prints usage on --help', async () => {
    expect((await call(['--out', 'x'])).code).toBe(2)
    expect((await call(['--state', 's', '--out', 'o', '--json'])).code).toBe(2)
    expect((await call(['--state', 's', '--out', 'o', '--reminder-hours', '0'])).code).toBe(2)
    expect((await call(['--state'])).err).toContain('needs a value')
    expect(await call(['--help'])).toMatchObject({ code: 0, out: PRECHECK_USAGE })
  })
})

describe('decide', () => {
  const repo = (name: string, status: 'diverged' | 'level', head: string) =>
    ({
      name,
      path: `/x/${name}`,
      branch: 'main',
      upstream: 'origin/main',
      ahead: 1,
      behind: 1,
      dirty_count: 0,
      dirty_files: [],
      status,
      attention: status === 'diverged' ? 'divergence' : null,
      detail: 'd',
      head
    }) satisfies RepoResult
  it('keys an item by repository, status and head', () => {
    expect(itemKey('r', 'diverged', 'abc')).toBe('r|diverged|abc')
    expect(itemKey('r', 'diverged', null)).toBe('r|diverged|')
  })
  it('carries first_seen across a standing item and keeps its last wake until a wake resets it', () => {
    const report = summarise([repo('r', 'diverged', 'h1')], { dryRun: false, fetch: true })
    const key = itemKey('r', 'diverged', 'h1')
    const state = {
      schema: 1 as const,
      items: { [key]: { first_seen: '2026-12-01T00:00:00Z', last_woken: '2026-12-11T09:00:00Z' } }
    }
    const { summary, next } = decide(report, state, new Date('2026-12-11T10:00:00Z'), 86_400_000)
    expect(summary.wake).toBe(false)
    expect(next.items[key]).toEqual(state.items[key])
  })
  it('reads a report without in-flight fields, keys an item with no repository row by name alone, and lists in-flight items', () => {
    const base = summarise([repo('r', 'diverged', 'h1')], { dryRun: false, fetch: true })
    const bare = { ...base, repos: [], in_flight: undefined, in_flight_seen: undefined } as unknown as SweepReport
    const { summary, next } = decide(bare, { schema: 1, items: {} }, new Date('2026-12-11T10:00:00Z'), 86_400_000)
    expect(summary).toMatchObject({ wake: true, in_flight: [] })
    expect(Object.keys(next.items)).toEqual([itemKey('r', 'diverged', null)])
    expect(next.in_flight).toEqual({})
    const flight = { name: 'r:w', status: 'diverged', detail: 'd', since: 's', quiet_until: 'q', key: 'k' } as const
    const listed = decide(
      { ...base, in_flight: [flight], dirty: [{ name: 'r', count: 2, files: [] }] },
      { schema: 1, items: {} },
      new Date(),
      86_400_000
    )
    expect(listed.summary.in_flight).toEqual([
      { name: 'r:w', status: 'diverged', detail: 'd', since: 's', quiet_until: 'q' }
    ])
    expect(listed.summary.dirty).toEqual(['r (2)'])
  })
})
