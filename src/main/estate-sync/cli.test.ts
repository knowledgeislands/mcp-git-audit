import { execFile } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { formatSummary, parseArgs, run, USAGE, UsageError } from './cli.js'
import { summarise } from './sweep.js'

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

const tmp = path.join(os.tmpdir(), 'mcp-git-audit-tests', 'estate-cli', `run-${process.pid}`)
const estate = path.join(tmp, 'estate')
const configFile = path.join(tmp, 'sync-holds.json')
const registry = path.join(tmp, 'registry.toml')

const makeRepo = async (name: string, withRemote: boolean): Promise<string> => {
  const repo = path.join(estate, 'group', name)
  await fs.mkdir(repo, { recursive: true })
  await git(repo, 'init', '-q', '-b', 'main')
  await git(repo, 'config', 'user.name', 'test')
  await git(repo, 'config', 'user.email', 'test@example.com')
  await fs.writeFile(path.join(repo, 'f.txt'), 'x')
  await git(repo, 'add', '.')
  await git(repo, 'commit', '-q', '-m', 'init')
  if (withRemote) {
    const bare = path.join(tmp, 'bare', `${name}.git`)
    await fs.mkdir(bare, { recursive: true })
    await git(bare, 'init', '-q', '--bare', '-b', 'main')
    await git(repo, 'remote', 'add', 'origin', bare)
    await git(repo, 'push', '-q', '-u', 'origin', 'main')
  }
  return repo
}

beforeAll(async () => {
  await fs.mkdir(estate, { recursive: true })
  await makeRepo('tools-level', true)
  const site = await makeRepo('apps-site', true)
  await fs.writeFile(path.join(site, 'g.txt'), 'y')
  await git(site, 'add', '.')
  await git(site, 'commit', '-q', '-m', 'more')
  await makeRepo('apps-compass.local', false)
  await fs.writeFile(
    configFile,
    JSON.stringify({
      schema: 1,
      roots: [{ path: estate, depth: 2 }],
      push: { hold: [{ match: 'apps-*', reason: 'a push deploys a site' }] }
    })
  )
  await fs.writeFile(registry, '[repositories."apps-compass.local"]\nlocal_only = true\n')
})
afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})

const capture = async (argv: string[]) => {
  let out = ''
  let err = ''
  const code = await run(
    argv,
    (s) => {
      out += s
    },
    (s) => {
      err += s
    }
  )
  return { code, out, err }
}

describe('parseArgs', () => {
  it('has safe defaults: fetch, real run, six jobs, home-relative files', () => {
    expect(parseArgs([], '/h')).toMatchObject({
      dryRun: false,
      fetch: true,
      json: false,
      jobs: 6,
      config: '/h/.config/ki/sync-holds.json',
      registry: '/h/.local/state/ki/registry.toml'
    })
  })
  it('reads every option', () => {
    const a = parseArgs(
      [
        '--dry-run',
        '--no-fetch',
        '--json',
        '--config',
        'c',
        '--registry',
        'r',
        '--repo',
        '/x',
        '--root',
        '/a:2',
        '--root',
        '/b',
        '--hold',
        'n=why',
        '--hold',
        'm=',
        '--jobs',
        '4',
        '-h'
      ],
      '/h'
    )
    expect(a).toMatchObject({
      dryRun: true,
      fetch: false,
      json: true,
      config: 'c',
      registry: 'r',
      repos: ['/x'],
      roots: [
        { path: '/a', depth: 2 },
        { path: '/b', depth: 3 }
      ],
      holds: [
        { match: 'n', reason: 'why' },
        { match: 'm', reason: 'held for this run' }
      ],
      jobs: 4,
      help: true
    })
    expect(parseArgs(['--help'], '/h').help).toBe(true)
  })
  it('rejects bad usage', () => {
    for (const argv of [['--bogus'], ['--config'], ['--hold', 'noequals'], ['--jobs', '0'], ['--jobs', 'x']]) {
      expect(() => parseArgs(argv, '/h')).toThrow(UsageError)
    }
  })
})

describe('run', () => {
  it('prints help', async () => {
    expect(await capture(['--help'])).toEqual({ code: 0, out: USAGE, err: '' })
  })
  it('exits 2 on a usage error', async () => {
    const r = await capture(['--nope'])
    expect(r.code).toBe(2)
    expect(r.err).toContain('unknown option')
  })
  it('exits 1 when the configuration is missing', async () => {
    const r = await capture(['--config', path.join(tmp, 'missing.json')])
    expect(r.code).toBe(1)
    expect(r.err).toContain('not readable')
  })
  it('sweeps on a dry run, as JSON, exiting 12 for the held push and skipping local_only', async () => {
    const r = await capture(['--config', configFile, '--registry', registry, '--dry-run', '--json'])
    expect(r.code).toBe(12)
    const report = JSON.parse(r.out)
    expect(report).toMatchObject({ dry_run: true, outcome: 'held_push', exit_code: 12 })
    const by = Object.fromEntries(report.repos.map((x: { name: string; status: string }) => [x.name, x.status]))
    expect(by).toEqual({ 'apps-compass.local': 'local_only', 'apps-site': 'held', 'tools-level': 'level' })
  })
  it('prints a summary without --json and lets --root, --repo and --hold override', async () => {
    await fs.writeFile(path.join(estate, 'group', 'tools-level', 'dirty.txt'), 'd')
    const r = await capture([
      '--config',
      configFile,
      '--registry',
      registry,
      '--root',
      `${estate}:2`,
      '--hold',
      'tools-level=wait',
      '--no-fetch'
    ])
    expect(r.code).toBe(12)
    expect(r.out).toContain('held_push: apps-site')
    expect(r.out).toContain('dirty: tools-level 1 file(s)')
    const one = await capture([
      '--config',
      configFile,
      '--registry',
      registry,
      '--root',
      `${estate}:2`,
      '--repo',
      path.join(estate, 'group', 'tools-level'),
      '--jobs',
      '1',
      '--dry-run'
    ])
    expect(one.out).toContain('dry run')
  })
  it('remembers reported held pushes in --state, never on a dry run, and reads a bad state as empty', async () => {
    const state = path.join(tmp, 'state', 'held.json')
    const base = ['--config', configFile, '--registry', registry, '--no-fetch', '--hold', 'tools-level=wait']
    expect((await capture([...base, '--state', state, '--dry-run'])).code).toBe(12)
    await expect(fs.stat(state)).rejects.toThrow()
    // an unreadable state is read as empty; a real run writes the held key
    expect((await capture([...base, '--state', state])).code).toBe(12)
    const written = JSON.parse(await fs.readFile(state, 'utf8'))
    expect(written.held).toEqual([expect.stringMatching(/^apps-site\|a push deploys a site\|/)])
    // already reported: no wake; non-string keys and a non-list are dropped
    await fs.writeFile(state, JSON.stringify({ held: [...written.held, 3], in_flight: {} }))
    const seen = await capture([...base, '--state', state])
    expect(seen.code).toBe(0)
    expect(JSON.parse(await fs.readFile(state, 'utf8')).held).toEqual(written.held)
    await fs.writeFile(state, JSON.stringify({ held: 'apps-site' }))
    expect((await capture([...base, '--state', state])).code).toBe(12)
  })
})

describe('formatSummary', () => {
  it('names attention and dirty repositories', () => {
    const text = formatSummary(
      summarise(
        [
          {
            name: 'a',
            path: '/a',
            head: null,
            branch: 'main',
            upstream: 'origin/main',
            ahead: 1,
            behind: 1,
            dirty_count: 2,
            dirty_files: ['x', 'y'],
            status: 'diverged',
            attention: 'divergence',
            detail: 'd'
          }
        ],
        {
          dryRun: false,
          fetch: true,
          inFlight: [
            { name: 'b:w', status: 'diverged', detail: 'd', since: '2026-12-11T10:00:00Z', quiet_until: 'q', key: 'k' }
          ]
        }
      )
    )
    expect(text).toContain('in flight: b:w (diverged) d, since 2026-12-11T10:00:00Z')
    expect(text).toContain('divergence: a (diverged) d')
    expect(text).toContain('dirty: a 2 file(s)')
  })
})
