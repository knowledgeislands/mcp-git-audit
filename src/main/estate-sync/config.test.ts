import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { globMatches, loadSyncConfig, pushHold, type SyncConfig, syncConfigSchema } from './config.js'
import { readLocalOnly } from './registry.js'

const dir = path.join(os.tmpdir(), 'mcp-git-audit-tests', 'estate-config', `run-${process.pid}`)

beforeAll(async () => {
  await fs.mkdir(dir, { recursive: true })
})
afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

const config: SyncConfig = syncConfigSchema.parse({
  schema: 1,
  roots: [{ path: '~/kis', depth: 3 }],
  push: {
    hold: [
      { match: 'apps-*', reason: 'a push deploys a site', source: 'standing rules' },
      { match: 'chezmoi', reason: 'dirty tree', when: 'dirty' }
    ]
  }
})

describe('syncConfigSchema', () => {
  it('fills defaults: no extra repos, main only, allow everything', () => {
    expect(config.repos).toEqual([])
    expect(config.branches).toEqual(['main'])
    expect(config.push.allow).toEqual(['*'])
  })
})

describe('loadSyncConfig', () => {
  it('reads a valid file', async () => {
    const file = path.join(dir, 'ok.json')
    await fs.writeFile(file, JSON.stringify({ schema: 1, roots: [{ path: '/x', depth: 2 }], push: {} }))
    expect((await loadSyncConfig(file)).roots[0]?.depth).toBe(2)
  })
  it('refuses a missing file rather than running with no holds', async () => {
    await expect(loadSyncConfig(path.join(dir, 'absent.json'))).rejects.toThrow(/not readable/)
  })
  it('refuses invalid JSON', async () => {
    const file = path.join(dir, 'bad.json')
    await fs.writeFile(file, '{nope')
    await expect(loadSyncConfig(file)).rejects.toThrow(/not valid JSON/)
  })
  it('refuses a file that breaks the schema', async () => {
    const file = path.join(dir, 'schema.json')
    await fs.writeFile(file, JSON.stringify({ schema: 2, roots: [], typo: true }))
    await expect(loadSyncConfig(file)).rejects.toThrow(/invalid/)
  })
})

describe('globMatches', () => {
  it('matches * and ? and escapes the rest', () => {
    expect(globMatches('apps-*', 'apps-compass.local')).toBe(true)
    expect(globMatches('a?c', 'abc')).toBe(true)
    expect(globMatches('a.c', 'abc')).toBe(false)
    expect(globMatches('apps-*', 'tools-mgit')).toBe(false)
  })
})

describe('pushHold', () => {
  it('holds a repository a hold entry names, with its source', () => {
    expect(pushHold(config, [], 'apps-x', false)).toEqual({
      reason: 'a push deploys a site',
      source: 'standing rules',
      match: 'apps-*'
    })
  })
  it('holds a dirty-only entry only while the tree is dirty', () => {
    expect(pushHold(config, [], 'chezmoi', false)).toBeNull()
    expect(pushHold(config, [], 'chezmoi', true)?.reason).toBe('dirty tree')
  })
  it('holds what this run names', () => {
    expect(pushHold(config, [{ match: 'tools-ki', reason: 'waits on Kris' }], 'tools-ki', false)).toEqual({
      reason: 'waits on Kris',
      source: undefined,
      match: 'tools-ki'
    })
  })
  it('holds a name no allow pattern matches', () => {
    const narrow = syncConfigSchema.parse({ ...config, push: { allow: ['tools-*'], hold: [] } })
    expect(pushHold(narrow, [], 'other', false)?.reason).toMatch(/allow-list/)
    expect(pushHold(narrow, [], 'tools-ki', false)).toBeNull()
  })
})

describe('readLocalOnly', () => {
  it('reads local_only repositories by name and path, ignoring the rest', async () => {
    const file = path.join(dir, 'registry.toml')
    await fs.writeFile(
      file,
      [
        'schema = 1',
        '',
        '[repositories."apps-compass.local"]',
        'local_only = true',
        'path = "/k/fo/apps-compass.local"',
        '',
        '[repositories."tools-a"]',
        'repository = "https://x/y"',
        'path = "/k/tools-a"',
        '',
        '[repositories."tools-a".stores]',
        'local_only = true',
        '',
        '[repositories.bare]',
        'local_only = true',
        '',
        '[other]',
        'local_only = true',
        '[repositories."last"]',
        'local_only = true'
      ].join('\n')
    )
    const { names, paths } = await readLocalOnly(file)
    expect([...names].sort()).toEqual(['apps-compass.local', 'bare', 'last'])
    expect([...paths]).toEqual(['/k/fo/apps-compass.local'])
  })
  it('reads nothing from a missing registry', async () => {
    const { names, paths } = await readLocalOnly(path.join(dir, 'none.toml'))
    expect(names.size + paths.size).toBe(0)
  })
})
