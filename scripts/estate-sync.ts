#!/usr/bin/env bun
// Sweep the estate's Git repositories (hourly sol-terra sync, without a model).
// Run: bun scripts/estate-sync.ts [--dry-run] [--json]; see --help.
import { run } from '../src/main/estate-sync/index.ts'

process.exitCode = await run(process.argv.slice(2), (s) => process.stdout.write(s), (s) => process.stderr.write(s))
