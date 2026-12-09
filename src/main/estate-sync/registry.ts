import * as fs from 'node:fs/promises'
import * as path from 'node:path'

/**
 * Names and paths of the repositories the KI registry marks `local_only`.
 * The registry is TOML; only the few keys the sweep needs are read, line by
 * line, so no TOML parser is a dependency. A missing registry means none.
 */
export const readLocalOnly = async (file: string): Promise<{ names: Set<string>; paths: Set<string> }> => {
  const names = new Set<string>()
  const paths = new Set<string>()
  let text: string
  try {
    text = await fs.readFile(file, 'utf8')
  } catch {
    return { names, paths }
  }
  let section: string | undefined
  let sectionPath: string | undefined
  let localOnly = false
  const flush = (): void => {
    if (section !== undefined && localOnly) {
      names.add(section)
      if (sectionPath !== undefined) paths.add(sectionPath)
    }
  }
  for (const line of text.split('\n')) {
    const header = /^\[repositories\.(?:"([^"]+)"|([^\].\s]+))\]\s*$/.exec(line)
    if (header !== null) {
      flush()
      section = header[1] ?? header[2]
      sectionPath = undefined
      localOnly = false
    } else if (/^\[/.test(line)) {
      flush()
      section = undefined
      localOnly = false
    } else if (/^local_only\s*=\s*true\s*$/.test(line)) {
      localOnly = true
    } else {
      const p = /^path\s*=\s*"([^"]*)"\s*$/.exec(line)
      if (p !== null) sectionPath = path.normalize(p[1] as string)
    }
  }
  flush()
  return { names, paths }
}
