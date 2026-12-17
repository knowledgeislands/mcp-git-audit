import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { run, stringMap } from './cli.js'
import type { SweepReport } from './sweep.js'

export const PRECHECK_USAGE = `Usage: estate-precheck --state <file> --out <file> [options] [estate-sync options]

Run the estate sweep for real and decide whether anything needs a person (an
automation's precheck: exit 0 starts the run, any other exit skips it).

Exit status: 0 wake (something is new, changed, or due its daily reminder),
3 stay quiet (level, or only standing items already reported), 2 usage error.
A sweep that itself fails (its exit 1 or 2) wakes, once a day.

Options:
  --state <file>          what has been reported: item key to when it last woke
  --out <file>            written on a wake: the summary the woken run reads
  --holds-file <file>     temporary holds, one name=reason per line (blank and # lines ignored);
                          a missing file means none. For holds the tracked list does not carry.
  --reminder-hours <n>    remind about a standing item after n hours (default 24)
  -h, --help              show this help
Every other option goes to the sweep (--dry-run, --hold name=reason, --config,
--root, --jobs ...). --json and --state are the wrapper's own: do not pass them on.
The state file is the wrapper's, written on every run, --dry-run included. It also
remembers when each in-flight worktree branch was first seen: one that only diverges
is quiet for 48 hours, one with unpushed commits for 24, then it wakes as new
(a new head restarts the clock; main checkouts are never quiet).
`

export interface WakeItem {
  key: string
  name: string
  status: string
  class: string
  detail: string
  why: 'new' | 'reminder' | 'standing'
}

export interface WakeSummary {
  schema: 1
  ran_at: string
  wake: boolean
  sweep_exit_code: number
  outcome: string
  counts: Record<string, number>
  /** New or reminder items first; standing ones follow, tagged. */
  attention: WakeItem[]
  dirty: string[]
  /** Linked-worktree branches still inside their quiet window: information only, never a wake. */
  in_flight: { name: string; status: string; detail: string; since: string; quiet_until: string }[]
  error?: string
}

interface PrecheckState {
  schema: 1
  items: Record<string, { first_seen: string; last_woken: string }>
  /** In-flight worktree branches: key (repo|status|head) to when first seen. Absent in older files. */
  in_flight?: Record<string, string>
}

const readState = async (file: string): Promise<PrecheckState> => {
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as Partial<PrecheckState>
    if (parsed.items !== null && typeof parsed.items === 'object') {
      return { schema: 1, items: parsed.items, in_flight: stringMap(parsed.in_flight) }
    }
  } catch {
    // missing or unreadable: nothing reported yet
  }
  return { schema: 1, items: {} }
}

/** The item identity: the repository, what is wrong, and the head it is wrong at. A new head is a new item. */
export const itemKey = (name: string, status: string, head: string | null): string => `${name}|${status}|${head ?? ''}`

/** Decide from a report and the earlier state; returns the summary and the next state. */
export const decide = (
  report: SweepReport,
  state: PrecheckState,
  now: Date,
  reminderMs: number
): { summary: WakeSummary; next: PrecheckState } => {
  const heads = new Map(report.repos.map((r) => [r.name, r.head]))
  const items: WakeItem[] = report.attention.map((a) => {
    const key = itemKey(a.name, a.status, heads.get(a.name) ?? null)
    const before = state.items[key]
    const due = before !== undefined && now.getTime() - Date.parse(before.last_woken) >= reminderMs
    return {
      key,
      name: a.name,
      status: a.status,
      class: a.class,
      detail: a.detail,
      why: before === undefined ? 'new' : due ? 'reminder' : 'standing'
    }
  })
  const wake = items.some((i) => i.why !== 'standing')
  const iso = now.toISOString()
  const next: PrecheckState = { schema: 1, items: {}, in_flight: report.in_flight_seen ?? {} }
  for (const i of items) {
    const before = state.items[i.key]
    /* v8 ignore next -- no wake means every item is standing, so `before` is set and the `?? iso` fallback is unreachable. */
    next.items[i.key] = { first_seen: before?.first_seen ?? iso, last_woken: wake ? iso : (before?.last_woken ?? iso) }
  }
  const order = { new: 0, reminder: 1, standing: 2 }
  items.sort((a, b) => order[a.why] - order[b.why])
  return {
    summary: {
      schema: 1,
      ran_at: report.ran_at,
      wake,
      sweep_exit_code: report.exit_code,
      outcome: report.outcome,
      counts: report.counts,
      attention: items,
      dirty: report.dirty.map((d) => `${d.name} (${d.count})`),
      in_flight: (report.in_flight ?? []).map(({ name, status, detail, since, quiet_until }) => ({
        name,
        status,
        detail,
        since,
        quiet_until
      }))
    },
    next
  }
}

/** Temporary holds, one `name=reason` per line; a missing or unreadable file means none. */
const readHolds = async (file: string | null): Promise<string[]> => {
  if (file === null) return []
  try {
    return (await fs.readFile(file, 'utf8'))
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#') && l.indexOf('=') > 0)
  } catch {
    return []
  }
}

class PrecheckUsageError extends Error {}

const parseOwn = (argv: readonly string[]) => {
  const forward: string[] = []
  let state: string | null = null
  let outFile: string | null = null
  let hours = 24
  let holdsFile: string | null = null
  let help = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string
    const need = (): string => {
      const v = argv[++i]
      if (v === undefined) throw new PrecheckUsageError(`${a} needs a value`)
      return v
    }
    if (a === '--state') state = need()
    else if (a === '--out') outFile = need()
    else if (a === '--holds-file') holdsFile = need()
    else if (a === '--reminder-hours') {
      hours = Number(need())
      if (!(hours > 0)) throw new PrecheckUsageError('--reminder-hours needs a positive number')
    } else if (a === '-h' || a === '--help') help = true
    else if (a === '--json') throw new PrecheckUsageError('--json is the wrapper’s own')
    else {
      forward.push(a)
      // keep an option's value attached to it, so a value is never read as ours
      if (['--config', '--registry', '--root', '--repo', '--hold', '--jobs'].includes(a)) forward.push(need())
    }
  }
  return { forward, state, outFile, hours, holdsFile, help }
}

/** Run the sweep and the wake decision as the command line does; returns the exit status. */
export const runPrecheck = async (
  argv: readonly string[],
  out: (s: string) => void,
  err: (s: string) => void,
  now: () => Date = () => new Date()
): Promise<number> => {
  let own: ReturnType<typeof parseOwn>
  try {
    own = parseOwn(argv)
    if (!own.help && (own.state === null || own.outFile === null)) {
      throw new PrecheckUsageError('--state and --out are required')
    }
  } catch (e) {
    err(`${(e as Error).message}\n${PRECHECK_USAGE}`)
    return 2
  }
  if (own.help) {
    out(PRECHECK_USAGE)
    return 0
  }
  const stateFile = path.resolve(own.state as string)
  const outFile = path.resolve(own.outFile as string)
  const holds = await readHolds(own.holdsFile)
  let sweepOut = ''
  let sweepErr = ''
  const state = await readState(stateFile)
  const at = now()
  const code = await run(
    ['--json', ...own.forward, ...holds.flatMap((h) => ['--hold', h])],
    (s) => {
      sweepOut += s
    },
    (s) => {
      sweepErr += s
    },
    { now: () => at, inFlightSeen: state.in_flight ?? {} }
  )
  let report: SweepReport | null = null
  if (code !== 1 && code !== 2) {
    try {
      report = JSON.parse(sweepOut) as SweepReport
    } catch {
      report = null
    }
  }
  let summary: WakeSummary
  let next: PrecheckState
  if (report === null) {
    const message = (sweepErr || sweepOut || `sweep exited ${code}`).trim().split('\n')[0] as string
    const key = `sweep-error|${message}`
    const before = state.items[key]
    const why =
      before === undefined
        ? 'new'
        : at.getTime() - Date.parse(before.last_woken) >= own.hours * 3_600_000
          ? 'reminder'
          : 'standing'
    const iso = at.toISOString()
    next = {
      schema: 1,
      in_flight: state.in_flight ?? {},
      items: {
        [key]: {
          first_seen: before?.first_seen ?? iso,
          /* v8 ignore next -- a standing item has a `before`, so the `?? iso` fallback is unreachable. */
          last_woken: why === 'standing' ? (before?.last_woken ?? iso) : iso
        }
      }
    }
    summary = {
      schema: 1,
      ran_at: iso,
      wake: why !== 'standing',
      sweep_exit_code: code,
      outcome: 'script_error',
      counts: {},
      attention: [{ key, name: 'estate-sync', status: 'script_error', class: 'script_error', detail: message, why }],
      dirty: [],
      in_flight: [],
      error: message
    }
  } else {
    ;({ summary, next } = decide(report, state, at, own.hours * 3_600_000))
  }
  await fs.mkdir(path.dirname(stateFile), { recursive: true })
  await fs.writeFile(stateFile, `${JSON.stringify(next, null, 2)}\n`)
  if (!summary.wake) {
    const n = summary.attention.length
    const f = summary.in_flight.length
    out(
      `estate-precheck: quiet (${summary.outcome}${n > 0 ? `, ${n} standing item(s) already reported` : ''}${f > 0 ? `, ${f} in flight` : ''})\n`
    )
    return 3
  }
  await fs.mkdir(path.dirname(outFile), { recursive: true })
  await fs.writeFile(outFile, `${JSON.stringify(summary, null, 2)}\n`)
  const fresh = summary.attention.filter((i) => i.why !== 'standing').length
  out(
    `estate-precheck: wake (${summary.outcome}, ${fresh} new or due, ${summary.attention.length - fresh} standing); summary in ${outFile}\n`
  )
  return 0
}
