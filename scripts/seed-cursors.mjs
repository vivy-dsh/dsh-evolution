#!/usr/bin/env node
/**
 * One-off cursor seeding for the AutoDream journal.
 *
 * The v2 ledger started empty — the retired engine kept consumed event ids, not per-session
 * cursors — so every historical session counted as new material and the first dreams replayed
 * the archive oldest-first. This script marks the owner's messages before a cutoff as read, so
 * the queue starts at the cutoff instead of November.
 *
 * Usage:
 *   node plugins/dsh-evolution/scripts/seed-cursors.mjs --before 2026-12-02T00:00:00+08:00
 *   node plugins/dsh-evolution/scripts/seed-cursors.mjs --before 2026-12-02T00:00:00+08:00 --apply
 *   node plugins/dsh-evolution/scripts/seed-cursors.mjs --revert
 *
 * Options:
 *   --home <dir>     DSH_HOME; defaults to $DSH_HOME.
 *   --before <iso>   Cutoff instant: owner messages older than this count as dreamt.
 *   --subject <id>   One subject directory; defaults to every subject found.
 *   --dry-run        Report only (the default).
 *   --apply          Back up, then write `dream.json` atomically.
 *   --revert         Restore the newest backup for each subject.
 */
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'

/** Sessions the dreamer itself skips; seeding them would only waste reads. */
const INTERNAL_SESSION = /^(?:worker-|orchestrator-|dream-|eval-|daydream-)/
const SESSION_FILE = 'session.v4.jsonl.zstd'

function parse(argv) {
  const options = { mode: 'dry-run', home: process.env.DSH_HOME, subject: undefined, before: undefined }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--dry-run') options.mode = 'dry-run'
    else if (arg === '--apply') options.mode = 'apply'
    else if (arg === '--revert') options.mode = 'revert'
    else if (arg === '--home') options.home = argv[++index]
    else if (arg === '--subject') options.subject = argv[++index]
    else if (arg === '--before') options.before = argv[++index]
    else throw new Error(`Unknown argument: ${arg}`)
  }
  if (!options.home) throw new Error('A DSH_HOME is required: pass --home or set DSH_HOME')
  if (options.mode !== 'revert') {
    if (!options.before) throw new Error('A cutoff is required: pass --before <ISO instant>')
    options.cutoff = Date.parse(options.before)
    if (!Number.isFinite(options.cutoff)) throw new Error(`Not an instant: ${options.before}`)
  }
  return options
}

function subjects(root, only) {
  if (only) return [only]
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && entry.name !== 'backup').map(entry => entry.name)
}

/** Every session the workspace registry knows about, in registry order, without duplicates. */
export function registeredSessions(home) {
  const file = join(home, 'storages', 'workspace.json')
  if (!existsSync(file)) throw new Error(`Missing workspace registry: ${file}`)
  const registry = JSON.parse(readFileSync(file, 'utf8'))
  const tables = registry?.tables?.workspaces ?? {}
  const ids = []
  for (const workspaceId of registry?.global?.workspaceIds ?? []) {
    for (const id of tables[workspaceId]?.sessionIds ?? []) {
      const sessionId = String(id)
      if (INTERNAL_SESSION.test(sessionId) || ids.includes(sessionId)) continue
      ids.push(sessionId)
    }
  }
  return ids
}

/** The session directory the dreamer's persistence would read, found by its id. */
function sessionFile(home, sessionId) {
  const root = join(home, 'sessions')
  if (!existsSync(root)) return undefined
  for (const workspace of readdirSync(root)) {
    const candidate = join(root, workspace, sessionId, SESSION_FILE)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/** Newest owner-message seq before the cutoff, or undefined when the session has nothing older. */
export function lastOwnerSeqBefore(file, cutoff) {
  let newest
  for (const line of zstdDecompressSync(readFileSync(file)).toString('utf8').split('\n')) {
    if (!line) continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    if (event?.type !== 'user/message' || event.data?.source?.kind !== 'user') continue
    const seq = Number(event.seq), time = Number(event.time)
    if (!Number.isFinite(seq) || !Number.isFinite(time) || time >= cutoff) continue
    if (newest === undefined || seq > newest) newest = seq
  }
  return newest
}

/** Per-session cursors for one home: only the sessions that actually hold words before the cutoff. */
export function seedPlan(home, cutoff) {
  const plan = []
  for (const sessionId of registeredSessions(home)) {
    const file = sessionFile(home, sessionId)
    if (file === undefined) continue
    const seq = lastOwnerSeqBefore(file, cutoff)
    if (seq !== undefined) plan.push({ sessionId, seq })
  }
  return plan
}

/** Merge a plan into a journal's cursors, keeping a cursor that is already further ahead. */
export function mergePlan(cursors, plan) {
  const merged = { ...(cursors ?? {}) }
  let changed = 0
  for (const { sessionId, seq } of plan) {
    if ((merged[sessionId] ?? 0) >= seq) continue
    merged[sessionId] = seq
    changed += 1
  }
  return { merged, changed }
}

function backup(journalFile) {
  const stamp = new Date().toISOString().replaceAll(':', '-')
  const target = `${journalFile}.bak-${stamp}`
  writeFileSync(target, readFileSync(journalFile))
  return target
}

function writeAtomic(file, value) {
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify(value))
  renameSync(temporary, file)
}

function main(argv) {
  const options = parse(argv)
  const dreamRoot = join(options.home, 'evolution', 'dream')
  const journals = subjects(dreamRoot, options.subject)
    .map(name => join(dreamRoot, name, 'dream.json'))
    .filter(file => existsSync(file))
  if (journals.length === 0) throw new Error(`No dream journal under ${dreamRoot}`)

  if (options.mode === 'revert') {
    for (const journalFile of journals) {
      const dir = dirname(journalFile)
      const backups = readdirSync(dir).filter(name => name.startsWith('dream.json.bak-')).sort()
      const latest = backups.at(-1)
      if (latest === undefined) { console.log(`${journalFile}: no backup`); continue }
      writeAtomic(journalFile, JSON.parse(readFileSync(join(dir, latest), 'utf8')))
      console.log(`${journalFile}: restored ${latest}`)
    }
    return
  }

  const plan = seedPlan(options.home, options.cutoff)
  const when = new Date(options.cutoff).toISOString()
  for (const journalFile of journals) {
    const state = JSON.parse(readFileSync(journalFile, 'utf8'))
    const { merged, changed } = mergePlan(state.cursors, plan)
    console.log(`${journalFile}: ${plan.length} sessions before ${when}, ${changed} cursor(s) to advance, ${Object.keys(state.cursors ?? {}).length} already stored`)
    if (options.mode !== 'apply' || changed === 0) continue
    const copy = backup(journalFile)
    writeAtomic(journalFile, { ...state, cursors: merged })
    console.log(`  backed up ${copy}; cursors now ${Object.keys(merged).length}`)
  }
  if (options.mode !== 'apply') console.log('dry run — pass --apply to write the journal')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2))
