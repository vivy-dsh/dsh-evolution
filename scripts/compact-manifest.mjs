#!/usr/bin/env node
/**
 * One-off compaction for the AutoDream journal.
 *
 * A settled request no longer needs its frozen material: the snapshot digest, the session count and the
 * ref count are all a later reader uses. This script replaces each settled `request.snapshot` with those
 * counts, which is what `dream.mjs` now does on settle — it exists because the manifest written before
 * that change still carries one 2–4 MB snapshot per request (35 MB after thirteen runs).
 *
 * Usage:
 *   node plugins/dsh-evolution/scripts/compact-manifest.mjs --dry-run
 *   node plugins/dsh-evolution/scripts/compact-manifest.mjs --apply
 *   node plugins/dsh-evolution/scripts/compact-manifest.mjs --revert
 *
 * Options:
 *   --home <dir>       DSH_HOME; defaults to $DSH_HOME.
 *   --subject <id>     One subject directory; defaults to every subject found.
 *   --dry-run          Report only (the default).
 *   --apply            Back up, then replace the manifest atomically.
 *   --revert           Restore the newest backup for each subject.
 */
import { readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, statSync, cpSync } from 'node:fs'
import { join } from 'node:path'

/** Request states that still need their frozen material. */
const ACTIVE = new Set(['launching', 'running'])
const TERMINAL_RUN = new Set(['completed', 'completed_empty', 'completed_rejected', 'blocked', 'planned_no_execute'])
/** `event:` + 64 hex, the shape a frozen snapshot has. */
const FROZEN = refs => Array.isArray(refs) && refs.length > 0 && typeof refs[0] === 'object'

function parse(argv) {
  const options = { mode: 'dry-run', home: process.env.DSH_HOME, subject: undefined }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--dry-run') options.mode = 'dry-run'
    else if (arg === '--apply') options.mode = 'apply'
    else if (arg === '--revert') options.mode = 'revert'
    else if (arg === '--home') options.home = argv[++index]
    else if (arg === '--subject') options.subject = argv[++index]
    else throw new Error(`Unknown argument: ${arg}`)
  }
  if (!options.home) throw new Error('A DSH_HOME is required: pass --home or set DSH_HOME')
  return options
}

function subjects(root, only) {
  if (only) return [only]
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && entry.name !== 'backup').map(entry => entry.name)
}

/** Strip every settled request's frozen material. Returns the number of requests rewritten. */
export function compact(state) {
  const runs = new Map((state.runs ?? []).map(run => [run.requestId, run]))
  let stripped = 0, bytes = 0
  for (const request of state.requests ?? []) {
    if (ACTIVE.has(request.status)) continue
    const snapshot = request.snapshot
    if (!snapshot || typeof snapshot !== 'object' || !FROZEN(snapshot.refs)) continue
    const run = runs.get(request.id)
    if (run && !TERMINAL_RUN.has(run.phase)) continue
    bytes += JSON.stringify(snapshot).length
    request.snapshot = {
      sessions: Array.isArray(snapshot.sessions) ? snapshot.sessions.length : 0,
      refs: Array.isArray(snapshot.refs) ? snapshot.refs.length : 0,
    }
    stripped++
  }
  return { stripped, bytes }
}

function stamp() {
  const now = new Date(), pad = value => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

function run(options) {
  const root = join(options.home, 'evolution', 'dream')
  let total = { stripped: 0, bytes: 0 }
  for (const subject of subjects(root, options.subject)) {
    const directory = join(root, subject), file = join(directory, 'manifest.json')
    if (!existsSync(file)) { console.log(`${subject}: no manifest`); continue }
    if (options.mode === 'revert') {
      const backups = existsSync(directory) ? readdirSync(directory).filter(name => name.startsWith('backup-')).sort() : []
      if (!backups.length) { console.log(`${subject}: no backup to revert`); continue }
      const source = join(directory, backups.at(-1), 'manifest.json')
      if (!existsSync(source)) { console.log(`${subject}: newest backup ${backups.at(-1)} has no manifest`); continue }
      cpSync(source, file)
      console.log(`${subject}: reverted from ${backups.at(-1)} (${statSync(file).size} bytes)`)
      continue
    }
    const before = statSync(file).size
    const state = JSON.parse(readFileSync(file, 'utf8'))
    const result = compact(state)
    total = { stripped: total.stripped + result.stripped, bytes: total.bytes + result.bytes }
    const after = Buffer.byteLength(JSON.stringify(state))
    if (options.mode === 'dry-run') {
      console.log(`${subject}: ${result.stripped} settled request(s), ${before} → ${after} bytes (not written; --apply to write)`)
      continue
    }
    if (!result.stripped) { console.log(`${subject}: nothing to compact (${before} bytes)`); continue }
    const directory2 = join(directory, `backup-${stamp()}`)
    mkdirSync(directory2, { recursive: true })
    cpSync(file, join(directory2, 'manifest.json'))
    const temporary = `${file}.${process.pid}.tmp`
    writeFileSync(temporary, JSON.stringify(state))
    renameSync(temporary, file)
    console.log(`${subject}: ${result.stripped} settled request(s), ${before} → ${after} bytes (backup ${directory2})`)
  }
  if (options.mode !== 'revert') console.log(`total: ${total.stripped} request(s), ${total.bytes} bytes of frozen material removed`)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try { run(parse(process.argv.slice(2))) } catch (error) { console.error(String(error?.message ?? error)); process.exitCode = 1 }
}
