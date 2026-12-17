import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { expandHome } from '../../utils/paths.js'
import { loadSyncConfig } from './config.js'
import { readLocalOnly } from './registry.js'
import { discoverRepos, type SweepReport, sweepEstate } from './sweep.js'

export const USAGE = `Usage: estate-sync [options]

Sweep the estate's Git repositories: fetch, fast-forward main, push what is not
held, and report level / ahead / behind / dirty. Never forces, never skips hooks,
never stashes, rebases or resets, never pushes a local_only repository.

Options:
  --dry-run          change nothing: no fast-forward, no push (fetch still runs)
  --no-fetch         do not fetch either (offline run; counts may be stale)
  --json             print the report as one JSON document (default: a summary)
  --config <file>    allow-list and hold list (default ~/.config/ki/sync-holds.json)
  --registry <file>  KI registry (default ~/.local/state/ki/registry.toml)
  --root <dir[:depth]>  replace the configured roots (repeatable; depth default 3)
  --repo <dir>       add one repository outright (repeatable)
  --hold <name=reason>  hold one repository's push for this run (repeatable)
  --state <file>     remember held pushes already reported (repo+hold+head), and when each
                     in-flight worktree branch was first seen. A standing hold stays in "holds"
                     but wakes only once per new head. Not written on --dry-run (without it,
                     in-flight "since" is always now).
  --jobs <n>         repositories handled at once (default 6)
  -h, --help         show this help

Exit status: 0 all level, 10 divergence, 11 failed hook or push, 12 held push
(unpushed commits waiting behind a hold), 13 fetch failed or repository unreadable,
1 internal error, 2 usage error. A hold with nothing unpushed is listed under
"holds" only: it never wakes and never changes the exit status. Every linked
worktree of each repository is swept too, found by git, at any depth.

In flight: a linked-worktree branch (off the sync branch) that only diverges is
quiet for 48 hours, and one with only unpushed commits for 24 hours, counted from
when that state at that head was first seen (a new head restarts the clock). It is
listed under "in_flight", never wakes and never changes the exit status; once the
window passes it is a normal attention item. Main checkouts are never quiet.
`

export interface CliArgs {
  dryRun: boolean
  fetch: boolean
  json: boolean
  config: string
  registry: string
  roots: { path: string; depth: number }[]
  repos: string[]
  holds: { match: string; reason: string }[]
  jobs: number
  state: string | null
  help: boolean
}

export class UsageError extends Error {}

export const parseArgs = (argv: readonly string[], home: string = os.homedir()): CliArgs => {
  const args: CliArgs = {
    dryRun: false,
    fetch: true,
    json: false,
    config: path.join(home, '.config/ki/sync-holds.json'),
    registry: path.join(home, '.local/state/ki/registry.toml'),
    roots: [],
    repos: [],
    holds: [],
    jobs: 6,
    state: null,
    help: false
  }
  const value = (i: number): string => {
    const v = argv[i + 1]
    if (v === undefined) throw new UsageError(`${argv[i]} needs a value`)
    return v
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string
    switch (a) {
      case '--dry-run':
        args.dryRun = true
        break
      case '--no-fetch':
        args.fetch = false
        break
      case '--json':
        args.json = true
        break
      case '-h':
      case '--help':
        args.help = true
        break
      case '--config':
        args.config = value(i++)
        break
      case '--state':
        args.state = value(i++)
        break
      case '--registry':
        args.registry = value(i++)
        break
      case '--repo':
        args.repos.push(value(i++))
        break
      case '--root': {
        const [p, d] = value(i++).split(/:(?=\d+$)/)
        args.roots.push({ path: p as string, depth: d === undefined ? 3 : Number(d) })
        break
      }
      case '--hold': {
        const spec = value(i++)
        const eq = spec.indexOf('=')
        if (eq < 1) throw new UsageError('--hold needs name=reason')
        args.holds.push({ match: spec.slice(0, eq), reason: spec.slice(eq + 1) || 'held for this run' })
        break
      }
      case '--jobs': {
        const n = Number(value(i++))
        if (!Number.isInteger(n) || n < 1 || n > 32) throw new UsageError('--jobs needs an integer from 1 to 32')
        args.jobs = n
        break
      }
      default:
        throw new UsageError(`unknown option: ${a}`)
    }
  }
  return args
}

export const formatSummary = (report: SweepReport): string => {
  const lines = [
    `estate sweep ${report.ran_at}${report.dry_run ? ' (dry run)' : ''}: ${report.outcome}, ${report.repos.length} repositories`,
    `  ${Object.entries(report.counts)
      .map(([k, v]) => `${k} ${v}`)
      .join(', ')}`
  ]
  for (const a of report.attention) lines.push(`  ${a.class}: ${a.name} (${a.status}) ${a.detail}`)
  for (const f of report.in_flight) lines.push(`  in flight: ${f.name} (${f.status}) ${f.detail}, since ${f.since}`)
  for (const h of report.holds) {
    lines.push(`  hold: ${h.name} (${h.hold}) ${h.ahead} unpushed${h.ahead === 0 ? ', standing' : ''}`)
  }
  for (const d of report.dirty) lines.push(`  dirty: ${d.name} ${d.count} file(s)`)
  return `${lines.join('\n')}\n`
}

/** What the state file remembers: held-push keys reported, and in-flight first-seen times. */
const readState = async (file: string | null): Promise<{ held: Set<string>; inFlight: Record<string, string> }> => {
  const none = { held: new Set<string>(), inFlight: {} }
  if (file === null) return none
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as { held?: unknown; in_flight?: unknown }
    const held = new Set(
      Array.isArray(parsed.held) ? parsed.held.filter((k): k is string => typeof k === 'string') : []
    )
    return { held, inFlight: stringMap(parsed.in_flight) }
  } catch {
    return none
  }
}

/** A string-to-string map from untrusted JSON; anything else is dropped. */
export const stringMap = (value: unknown): Record<string, string> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).filter((e): e is [string, string] => typeof e[1] === 'string'))
    : {}

/** Run the sweep as the command line does; returns the exit status. */
export const run = async (
  argv: readonly string[],
  out: (s: string) => void,
  err: (s: string) => void,
  /** `inFlightSeen` seeds in-flight first-seen times when no --state is given (the precheck's own state); `now` is the clock. */
  ctx: { now?: () => Date; inFlightSeen?: Record<string, string> } = {}
): Promise<number> => {
  let args: CliArgs
  try {
    args = parseArgs(argv)
  } catch (e) {
    err(`${(e as Error).message}\n${USAGE}`)
    return 2
  }
  if (args.help) {
    out(USAGE)
    return 0
  }
  try {
    const config = await loadSyncConfig(args.config)
    const roots = args.roots.length > 0 ? args.roots : config.roots
    const repos = [...config.repos, ...args.repos]
    const repoPaths = await discoverRepos(roots, repos)
    const seen = await readState(args.state)
    const report = await sweepEstate({
      seenHolds: seen.held,
      inFlightSeen: args.state === null ? (ctx.inFlightSeen ?? {}) : seen.inFlight,
      ...(ctx.now === undefined ? {} : { now: ctx.now }),
      config,
      repoPaths,
      safeRoots: [...roots.map((r) => r.path), ...repos].map(expandHome),
      dryRun: args.dryRun,
      fetch: args.fetch,
      jobs: args.jobs,
      localOnly: await readLocalOnly(args.registry),
      extraHolds: args.holds
    })
    if (args.state !== null && !args.dryRun) {
      const keys = new Set([
        ...seen.held,
        ...report.attention.map((a) => a.key).filter((k): k is string => k !== undefined)
      ])
      await fs.mkdir(path.dirname(args.state), { recursive: true })
      await fs.writeFile(
        args.state,
        `${JSON.stringify({ schema: 1, held: [...keys].sort(), in_flight: report.in_flight_seen }, null, 2)}\n`
      )
    }
    out(args.json ? `${JSON.stringify(report, null, 2)}\n` : formatSummary(report))
    return report.exit_code
  } catch (e) {
    err(`estate-sync: ${(e as Error).message}\n`)
    return 1
  }
}
