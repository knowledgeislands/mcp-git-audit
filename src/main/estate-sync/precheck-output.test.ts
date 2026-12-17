import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

// The sweep is stubbed here: its real runs never print a report that will not
// parse, so only a stub reaches the precheck's guard for one.
const sweep = vi.hoisted(() => ({ code: 0, out: '' }))
vi.mock('./cli.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./cli.js')>()),
  run: async (_argv: readonly string[], out: (s: string) => void) => {
    if (sweep.out !== '') out(sweep.out)
    return sweep.code
  }
}))

const { runPrecheck } = await import('./precheck.js')

const tmp = path.join(os.tmpdir(), 'mcp-git-audit-tests', 'estate-precheck-output', `run-${process.pid}`)
afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})

const call = async (name: string) => {
  const out = path.join(tmp, `${name}-out.json`)
  const code = await runPrecheck(
    ['--state', path.join(tmp, `${name}-state.json`), '--out', out],
    () => undefined,
    () => undefined
  )
  return { code, summary: JSON.parse(await fs.readFile(out, 'utf8')) }
}

describe('runPrecheck on sweep output that is not a report', () => {
  it('wakes on the first line of output that will not parse', async () => {
    Object.assign(sweep, { code: 0, out: 'not a report\nsecond line' })
    const r = await call('garbled')
    expect(r.code).toBe(0)
    expect(r.summary).toMatchObject({ outcome: 'script_error', sweep_exit_code: 0, error: 'not a report' })
  })

  it('wakes naming the exit status when the sweep printed nothing', async () => {
    Object.assign(sweep, { code: 10, out: '' })
    const r = await call('silent')
    expect(r.code).toBe(0)
    expect(r.summary).toMatchObject({ outcome: 'script_error', sweep_exit_code: 10, error: 'sweep exited 10' })
  })
})
