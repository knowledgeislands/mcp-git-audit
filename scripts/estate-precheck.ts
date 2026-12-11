#!/usr/bin/env bun
// Precheck for the hourly estate sync automation: sweep for real, exit 0 only when a person is needed.
// Run: bun scripts/estate-precheck.ts --state <file> --out <file> [estate-sync options]; see --help.
import { runPrecheck } from '../src/main/estate-sync/index.ts'

process.exitCode = await runPrecheck(process.argv.slice(2), (s) => process.stdout.write(s), (s) => process.stderr.write(s))
