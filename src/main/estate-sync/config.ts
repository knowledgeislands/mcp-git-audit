import * as fs from 'node:fs/promises'
import { z } from 'zod'

const holdSchema = z
  .object({
    match: z.string().min(1),
    reason: z.string().min(1),
    source: z.string().optional(),
    when: z.enum(['always', 'dirty']).default('always')
  })
  .strict()

export const syncConfigSchema = z
  .object({
    schema: z.literal(1),
    roots: z.array(z.object({ path: z.string().min(1), depth: z.number().int().min(1).max(6) }).strict()).min(1),
    repos: z.array(z.string().min(1)).default([]),
    branches: z.array(z.string().min(1)).min(1).default(['main']),
    push: z
      .object({
        allow: z.array(z.string().min(1)).default(['*']),
        hold: z.array(holdSchema).default([])
      })
      .strict()
  })
  .strict()

export type SyncConfig = z.infer<typeof syncConfigSchema>
export type PushHold = z.infer<typeof holdSchema>

/**
 * Read and validate the tracked sweep configuration (the sync allow-list and
 * hold list, rendered by chezmoi). A missing or invalid file is an error, never
 * an empty hold list: losing the holds would let the sweep push held repos.
 */
export const loadSyncConfig = async (file: string): Promise<SyncConfig> => {
  let text: string
  try {
    text = await fs.readFile(file, 'utf8')
  } catch {
    throw new Error(`sync configuration not readable: ${file}`)
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new Error(`sync configuration is not valid JSON: ${file}`)
  }
  const parsed = syncConfigSchema.safeParse(raw)
  if (!parsed.success) {
    throw new Error(
      `sync configuration invalid (${file}): ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`
    )
  }
  return parsed.data
}

/** Glob over a repository name: `*` matches any run, `?` one character. */
export const globMatches = (pattern: string, name: string): boolean => {
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${source}$`).test(name)
}

export interface HoldReason {
  reason: string
  source: string | undefined
  /** The hold's own `match` pattern; absent when the allow-list fallback holds it. */
  match?: string
}

/**
 * The hold that stops a push of repository `name`, or null when it may go. A
 * hold wins over the allow-list; a name no allow pattern matches is held too.
 */
export const pushHold = (
  config: SyncConfig,
  extraHolds: readonly { match: string; reason: string }[],
  name: string,
  dirty: boolean
): HoldReason | null => {
  const holds: PushHold[] = [
    ...config.push.hold,
    ...extraHolds.map((h) => ({ ...h, source: undefined, when: 'always' as const }))
  ]
  for (const hold of holds) {
    if (globMatches(hold.match, name) && (hold.when === 'always' || dirty)) {
      return { reason: hold.reason, source: hold.source, match: hold.match }
    }
  }
  if (!config.push.allow.some((p) => globMatches(p, name)))
    return { reason: 'not on the push allow-list', source: undefined }
  return null
}
