/**
 * AutoDream domain state. Evolution owns the whole chain: the eligibility gate, the frozen snapshot,
 * the refinement Session (`dream-session.mjs` creates it the way upstream's webhook path does) and the
 * journal every later call is authorized against. No admission pipeline sits in front of it.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, writeFile, rename, rm, open } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { resolveSubject } from '../../_shared/subject.mjs'
import { callComponent } from '../../_shared/ipc.mjs'

export const DREAM_DEFAULTS = Object.freeze({
  enabled: true,
  /** One refinement cycle. A productive run and a failure both start it. */
  cooldownHours: 12,
  /** A run that analyzed its material and found nothing to change starts this shorter one instead. */
  emptyCooldownHours: 2,
  /** A run needs at least this much new material; not a wall the backlog has to climb. */
  minSessions: 1,
  minPrimaryEvents: 5,
  /** Per-run bounds, so one cycle can actually be read inside one execution budget. */
  maxSessions: 6,
  maxRefs: 300,
})
/** How often the schedule re-reads the gate. The early gate is one journal read, so a tick is cheap. */
export const DREAM_CHECK_INTERVAL_MS = 15 * 60 * 1000
/** How long one refinement may run before it stops holding the gate: a stuck Session, not a retry loop. */
export const DREAM_RUN_TIMEOUT_MS = 2 * 60 * 60 * 1000
/** How long an accepted plan may wait for `execute` before the run is settled instead of held. */
export const DREAM_EXECUTE_GRACE_MS = 5 * 60 * 1000
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
// Must match the SkillOwner's assetDigest wire contract.
/** Canonical digest of a skill entry. The skill owner re-computes it on staging, so it must be exported. */
export const assetDigest = value => {
  const canonical = v => Array.isArray(v) ? v.map(canonical) : v !== null && typeof v === 'object'
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, canonical(x)])) : v
  return hash(canonical(value))
}
const clone = value => structuredClone(value)
/** One call's worth of steps: the caller's own count wins, otherwise the run's counter advances by one. */
const stepCount = (run, body) => Math.max(run.steps ?? 0, Number.isInteger(body?.steps) ? body.steps : (run.steps ?? 0) + 1)
/**
 * Drop a settled request's frozen material. The manifest used to keep one 2–4 MB snapshot per request
 * forever (35 MB after thirteen runs); the digest is all a later reader needs.
 */
/**
 * The per-run record a later reader needs to answer "why zero candidates" without opening a session log by
 * hand: how much material there was, how much was read, how many steps it took, and what it settled as.
 */
const runMetrics = (run, item) => ({
  sessions: Number(item?.snapshot?.sessions ?? 0),
  refs: Number(item?.snapshot?.refs ?? 0),
  refsRead: run.refsRead ?? 0,
  coverage: run.coverage?.length ?? 0,
  candidates: run.candidates?.length ?? 0,
  deferred: run.deferred ?? 0,
  steps: run.steps ?? 0,
  signals: run.signals ?? null,
  outcome: run.phase,
})

const stripSnapshot = item => {
  if (!item?.snapshot || typeof item.snapshot !== 'object') return
  const sessions = Array.isArray(item.snapshot.sessions) ? item.snapshot.sessions.length : 0
  const refs = Array.isArray(item.snapshot.refs) ? item.snapshot.refs.length : 0
  item.snapshot = { sessions, refs }
}
function refuse(message, code = 'EVOLUTION_DREAM_REFUSED') { throw Object.assign(new Error(message), { code }) }
const terminal = run => ['completed', 'completed_empty', 'completed_rejected'].includes(run.phase)
/** A run still expected to make progress: neither settled nor given up on after its deadline. */
const live = run => !terminal(run) && !run.timedOutAt
/** A request still holding the one-run gate: launched, inside its deadline, and not settled by its run. */
const inFlight = (request, state, now) => {
  if (!['launching', 'running'].includes(request.status)) return false
  if (request.deadlineAt && Date.parse(request.deadlineAt) <= now) return false
  const run = state.runs.find(run => run.requestId === request.id)
  return !run || live(run)
}
const writes = new Map()

/** Consecutive scheduled checks that may fail before the panel reports an error, matching `Effects` in dsh-superagent. */
export const DREAM_FAILURES_BEFORE_ERROR = 3

/** Atomic, installation/subject-scoped manifest, with an OS-process lock. No model or asset bodies in this journal. */
export class DreamJournal {
  /** @param {string} home - DSH_HOME. @param {string} subjectId - installation/owner identity. @param {string} [root] - journal family: `dream` or `daydream`. */
  constructor(home, subjectId, root = 'dream') { this.dir = join(home, 'evolution', root, subjectId); this.file = join(this.dir, 'manifest.json') }
  async read() {
    try {
      const value = JSON.parse(await readFile(this.file, 'utf8'))
      if (value.version !== 1) refuse('Unsupported Dream manifest version')
      // A journal written before a setting existed carries no key for it, and a missing bound is not
      // "no bound": `maxRefs - taken` is NaN, `slice(0, NaN)` is empty, and every session disappears.
      // Fill the defaults here so the gate, the bound and the panel all read a complete config; the
      // next write persists the fill.
      value.config = { ...DREAM_DEFAULTS, ...(value.config ?? {}) }
      return value
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return { version: 1, config: { ...DREAM_DEFAULTS }, consumed: [], requests: [], runs: [] }
    }
  }
  async update(change) {
    const previous = writes.get(this.file) ?? Promise.resolve()
    const pending = previous.catch(() => {}).then(() => this.updateLocked(change))
    writes.set(this.file, pending)
    try { return await pending } finally { if (writes.get(this.file) === pending) writes.delete(this.file) }
  }
  async updateLocked(change) {
    await mkdir(this.dir, { recursive: true })
    const lock = join(this.dir, 'manifest.lock')
    let owned = false
    for (let attempt = 0; attempt < 100; attempt++) {
      try { await mkdir(lock); owned = true; await writeFile(join(lock, 'pid'), String(process.pid)); break }
      catch (error) {
        // Windows can report a just-removed directory as EPERM until its handle closes.
        if (!['EEXIST', 'EPERM'].includes(error.code)) throw error
        try {
          const pid = Number(await readFile(join(lock, 'pid'), 'utf8'))
          if (pid > 0) { try { process.kill(pid, 0) } catch (dead) { if (dead.code === 'ESRCH') { await rm(lock, { recursive: true, force: true }); continue } } }
        } catch { /* a live owner may still be creating its pid file */ }
        await new Promise(done => setTimeout(done, 20))
      }
    }
    if (!owned) refuse('Dream journal is busy', 'EVOLUTION_CONFLICT')
    try {
      const value = await this.read(), result = await change(value)
      const temporary = `${this.file}.${randomUUID()}.tmp`
      const handle = await open(temporary, 'wx')
      try { await handle.writeFile(JSON.stringify(value)); await handle.sync() } finally { await handle.close() }
      await rename(temporary, this.file)
      return clone(result)
    } finally { await rm(lock, { recursive: true, force: true }) }
  }
}

/** Text of one message's content blocks, for signal classification only. */
const messageText = content => (Array.isArray(content) ? content : [])
  // Do not require the block `type`: stored events and reconstructed contexts differ on whether it is
  // present, and a missing label must never hide a correction.
  .filter(part => part && typeof part === 'object' && typeof part.text === 'string')
  .map(part => part.text).join('\n')
/** A correction, not just any sentence: this word list is deliberately narrow. */
const CORRECTION = /(?:别用|别再用|不要再|不是这样|错了|不对，|改成|应该是|shouldn'?t|don'?t|instead|that'?s wrong|actually it)/i
/** A standing preference, the second kind of first-class skill signal. */
const PREFERENCE = /(?:以后|从现在起|总是|一律|never|always|prefer|记住|别再)/i
/**
 * Classify one primary event by what it teaches: a correction, a standing preference, a failure, or
 * nothing. Counting events alone cannot tell a hundred smooth turns from one "no, do it this way", and
 * that difference is exactly why a refinement run can hold plenty of material and nothing to learn.
 * @returns {'correction'|'preference'|'failure'|'none'} the signal.
 */
export function signalOf(event, call) {
  if (event?.type === 'user/message') {
    const text = messageText(event.data?.content)
    if (CORRECTION.test(text)) return 'correction'
    if (PREFERENCE.test(text)) return 'preference'
    return 'none'
  }
  if (event?.type === 'tool/result') {
    const text = messageText(event.data?.message?.content) || String(event.data?.message?.content ?? '')
    if (event.data?.isError === true || /^\s*(?:error|failed|exception)\b/i.test(text)) return 'failure'
  }
  return 'none'
}
/** Signal counts for one set of frozen refs. */
export function countSignals(refs) {
  const counts = { correction: 0, preference: 0, failure: 0, none: 0 }
  for (const ref of refs ?? []) if (ref?.signal in counts) counts[ref.signal] += 1
  return counts
}

/** Only original human messages and tool receipts inside completed source turns count. */
export function primaryEvidence({ sessionId, workspace, events, inheritedEventCount = 0 }) {
  if (/^(?:worker-|orchestrator-|dream-|eval-)/.test(sessionId)) return []
  const completed = new Set(events.filter(e => e.type === 'turn/end' && e.data?.reason?.kind === 'completed').map(e => e.data.turn))
  const calls = new Map(events.filter(event => event.type === 'tool/call').map(event => [event.data.callId, event.data]))
  let turn
  const refs = []
  for (const event of events) {
    if (event.type === 'turn/start') turn = event.data.turn
    if (event.seq < inheritedEventCount || !completed.has(event.data?.turn ?? turn)) continue
    if (event.type !== 'tool/result' && !(event.type === 'user/message' && event.data?.source?.kind === 'user')) continue
    const call = event.type === 'tool/result' ? calls.get(event.data?.message?.toolCallId) : undefined
    if (event.type === 'tool/result' && (!call || /^(?:skill$|todo_|subagent$|send_message$|list_agents$|interrupt_agent$|orchestrator_|harness_|dream_)/.test(call.name))) continue
    // The source object excludes seq/time so inherited/re-emitted duplicate messages deduplicate.
    const digest = hash({ type: event.type, data: event.data, ...(call ? { call: { name: call.name, arguments: call.arguments } } : {}) })
    refs.push({ id: `event:${digest}`, sessionId, workspace, seq: event.seq, digest, type: event.type, ...(call ? { toolName: call.name } : {}), time: event.time, signal: signalOf(event, call) })
  }
  return refs
}

/** Use source-owned persistence and registered Workspace membership, never guessed on-disk paths. */
export async function scanDreamEvidence(ctx, { sessionId, crossSession = true } = {}) {
  const registry = ctx.get('workspaceRegistry'), persistence = ctx.get('sessionPersistence')
  if (!registry || !persistence) refuse('Workspace registry or Session persistence unavailable')
  await persistence.flush()
  const seen = new Set(), sessions = [], refs = []
  for (const workspace of registry.list()) {
    for (const raw of workspace.sessionIds) {
      const id = String(raw)
      if (seen.has(id) || (!crossSession && id !== sessionId)) continue
      seen.add(id)
      if (/^(?:worker-|orchestrator-|dream-|eval-)/.test(id)) continue
      const handle = await persistence.open(id, 'read')
      try {
        // One read fixes the immutable upper bound. Newly appended events are deferred.
        const { events } = await handle.read()
        const primary = primaryEvidence({ sessionId: id, workspace: workspace.path, events, inheritedEventCount: handle.inheritedEventCount })
        if (!primary.length) continue
        sessions.push({ sessionId: id, workspace: workspace.path, upperBound: events.length, digest: hash(events), inheritedEventCount: handle.inheritedEventCount })
        refs.push(...primary)
      } finally { await handle.close() }
    }
  }
  return { sessions, refs: [...new Map(refs.map(ref => [ref.id, ref])).values()] }
}

/**
 * Bound one run to material it can actually read: sessions whose oldest unconsumed ref is earliest come
 * first, so the backlog drains in order instead of re-sampling the same popular session forever.
 * A session that does not fit is kept with `truncated` and the count still waiting.
 */
export function boundSnapshot(snapshot, config) {
  // `read()` fills defaults, but this function is also the last gate before material is frozen: a
  // caller handing it a partial config must not silently bound a run down to zero refs.
  const maxSessions = Number.isInteger(config?.maxSessions) && config.maxSessions > 0 ? config.maxSessions : DREAM_DEFAULTS.maxSessions
  const maxRefs = Number.isInteger(config?.maxRefs) && config.maxRefs > 0 ? config.maxRefs : DREAM_DEFAULTS.maxRefs
  const firstAt = new Map()
  for (const ref of snapshot.refs) {
    const at = Number.isFinite(ref.time) ? ref.time : 0
    const prior = firstAt.get(ref.sessionId)
    if (prior === undefined || at < prior) firstAt.set(ref.sessionId, at)
  }
  const ordered = [...snapshot.sessions].sort((a, b) => (firstAt.get(a.sessionId) ?? 0) - (firstAt.get(b.sessionId) ?? 0))
  const refs = [], sessions = []
  let taken = 0
  for (const session of ordered) {
    if (sessions.length >= maxSessions || taken >= maxRefs) break
    const own = snapshot.refs.filter(ref => ref.sessionId === session.sessionId)
    const slice = own.slice(0, Math.max(maxRefs - taken, 0))
    if (!slice.length) continue
    refs.push(...slice); taken += slice.length
    sessions.push(slice.length < own.length ? { ...session, truncated: true, remaining: own.length - slice.length } : session)
  }
  return { sessions, refs }
}

export function dreamGate(state, snapshot, now = Date.now()) {
  const consumed = new Set(state.consumed), refs = snapshot.refs.filter(ref => !consumed.has(ref.id))
  const sessionCount = new Set(refs.map(ref => ref.sessionId)).size, primaryEventCount = refs.length
  // Refs written before this field existed carry no signal: only judge the signal when it is present, so
  // an old manifest does not become ineligible overnight.
  const signals = countSignals(refs)
  const signalRefs = signals.correction + signals.preference + signals.failure
  const hasSignalInfo = refs.some(ref => typeof ref.signal === 'string')
  // A productive run starts the normal cycle. A failure backs off exponentially (12h → 24h → 48h …,
  // capped at a week) so a run that keeps dying is not retried by every tick. An analyzed no-op starts
  // the shorter cycle: proving "nothing to change" must not spend the window it just cleared.
  const completed = state.lastCompletedAt ? Date.parse(state.lastCompletedAt) : 0
  const failed = state.lastFailedAt ? Date.parse(state.lastFailedAt) : 0
  const failures = Math.max(Number(state.consecutiveFailures ?? 0), 1)
  const backoff = failed > completed
    ? Math.min(state.config.cooldownHours * 2 ** (failures - 1), 168) * 3600000
    : state.config.cooldownHours * 3600000
  let reason = 'eligible'
  if (!state.config.enabled) reason = 'disabled'
  else if (state.lastEmptyAt && now - Date.parse(state.lastEmptyAt) < state.config.emptyCooldownHours * 3600000) reason = 'cooldown_empty'
  else if (failed > completed && now - failed < backoff) reason = 'cooldown'
  else if (completed && now - completed < state.config.cooldownHours * 3600000) reason = 'cooldown'
  else if (sessionCount < state.config.minSessions) reason = 'insufficient_sessions'
  else if (primaryEventCount < state.config.minPrimaryEvents) reason = 'insufficient_evidence'
  else if (hasSignalInfo && signalRefs === 0) reason = 'insufficient_signal'
  return { at: new Date(now).toISOString(), eligible: reason === 'eligible', reason, sessionCount, primaryEventCount, signalRefs, signals }
}

/** An event digest is 64 lowercase hex; a ref id is exactly `event:` plus that digest. */
const DIGEST = /^[a-f0-9]{64}$/
/**
 * Resolve references against one frozen snapshot. Three spellings are accepted so a plan never has to
 * inline dozens of 64-hex digests: the canonical id, `#<seq>` inside the card's own session, and
 * `s<index>#<seq>` where the index is the session's position in the list `claim` returned. Every
 * spelling resolves back to the canonical id, so storage, digests and later reads never change.
 */
function refResolver(snapshot) {
  const refs = snapshot?.refs ?? [], sessions = snapshot?.sessions ?? []
  const known = new Map(refs.map(ref => [ref.id, ref]))
  const bySessionSeq = new Map(refs.map(ref => [`${ref.sessionId}#${ref.seq}`, ref.id]))
  const order = new Map(sessions.map((session, at) => [session.sessionId, at + 1]))
  const examples = sessionId => {
    const sample = refs.filter(ref => ref.sessionId === sessionId).slice(0, 2)
    return sample.length ? sample.map(ref => `s${order.get(ref.sessionId)}#${ref.seq}`).join(' or ') : ''
  }
  /**
   * @param {unknown} raw - what the plan wrote.
   * @param {string|undefined} ownSession - the card's declared session, used by a bare `#<seq>`.
   * @returns {{id: string}|{problem: string}}
   */
  const one = (raw, ownSession) => {
    const value = typeof raw === 'string' ? raw.trim() : ''
    if (!value) return { problem: 'a ref must be a non-empty string' }
    if (known.has(value)) return { id: value }
    if (known.has(`event:${value}`)) return { id: `event:${value}` }
    // `event:<seq>:<digest>` is how a reader copies a listing: repair it, never accept the shape.
    const legacy = /^event:\d+:([a-f0-9]{64})$/.exec(value)
    if (legacy && known.has(`event:${legacy[1]}`)) return { id: `event:${legacy[1]}` }
    const short = /^(?:s(\d+))?#(\d+)$/.exec(value)
    if (short) {
      const seq = Number(short[2]), declared = short[1] ? sessions[Number(short[1]) - 1]?.sessionId : ownSession
      if (declared && bySessionSeq.has(`${declared}#${seq}`)) return { id: bySessionSeq.get(`${declared}#${seq}`) }
      // A wrong session label must not cost a retry: accept the one session that does hold this seq.
      const holders = sessions.map(session => session.sessionId).filter(id => bySessionSeq.has(`${id}#${seq}`))
      if (holders.length === 1) return { id: bySessionSeq.get(`${holders[0]}#${seq}`) }
      if (!declared) return { problem: `"${value}" names no session; write s<index>#<seq> using an index from claim, or the canonical id` }
      return { problem: `"${value}" names no frozen ref in ${declared}` }
    }
    return { problem: `"${value}" is not a ref id; use s<index>#<seq>, "#<seq>" inside a fact card, or the canonical "event:" + 64 hex` }
  }
  return { one, known, sessions, examples }
}
/**
 * One plan with every citable id resolved and every fact card attributed to the session its refs came
 * from. Attribution is mechanical work the snapshot already holds: a plan is refused only when its refs
 * genuinely mix sessions, never because the reader could not remember which session an id belonged to.
 * @returns {{plan: object, repaired: number, defect: string|null}}
 */
function resolvePlanRefs(proposal, snapshot) {
  const resolver = refResolver(snapshot)
  const nothing = { plan: proposal, repaired: 0, defect: null }
  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) return { ...nothing, defect: 'Plan must be an object' }
  let repaired = 0
  const list = (value, ownSession, where, fallback) => {
    if (!Array.isArray(value)) return { ids: fallback }
    const ids = []
    for (const raw of value) {
      const resolved = resolver.one(raw, ownSession)
      if (resolved.problem) {
        const hint = ownSession && resolver.examples(ownSession) ? `; from that session use e.g. ${resolver.examples(ownSession)}` : ''
        return { problem: `${where}: ${resolved.problem}${hint}` }
      }
      if (resolved.id !== raw) repaired++
      ids.push(resolved.id)
    }
    return { ids }
  }
  const carded = []
  for (const [index, card] of (Array.isArray(proposal.factCards) ? proposal.factCards : []).entries()) {
    if (!card || typeof card !== 'object') return { ...nothing, repaired, defect: `Fact card #${index} must be an object` }
    if (!Array.isArray(card.refs) || !card.refs.length) return { ...nothing, repaired, defect: `Fact card #${index} cites no refs; a card must cite the refs it actually read` }
    const declared = typeof card.sessionId === 'string' && card.sessionId ? card.sessionId : undefined
    const refs = list(card.refs, declared, `Fact card #${index}`)
    if (refs.problem) return { ...nothing, repaired, defect: refs.problem }
    const owners = [...new Set(refs.ids.map(id => resolver.known.get(id)?.sessionId).filter(Boolean))]
    if (owners.length > 1) return { ...nothing, repaired, defect: `Fact card #${index} mixes refs from ${owners.join(' and ')}; one card cites one session` }
    const sessionId = owners[0] ?? declared
    if (!sessionId) return { ...nothing, repaired, defect: `Fact card #${index} cites no ref from a frozen session` }
    if (declared !== undefined && declared !== sessionId) repaired++
    carded.push({ ...card, sessionId, refs: refs.ids })
  }
  const coverage = list(proposal.coverage, undefined, 'Coverage', proposal.coverage)
  if (coverage.problem) return { ...nothing, repaired, defect: coverage.problem }
  const candidates = []
  for (const [index, candidate] of (Array.isArray(proposal.candidates) ? proposal.candidates : []).entries()) {
    if (!candidate || typeof candidate !== 'object') return { ...nothing, repaired, defect: `Candidate #${index} must be an object` }
    const refs = list(candidate.refs, undefined, `Candidate #${index}`, candidate.refs)
    if (refs.problem) return { ...nothing, repaired, defect: refs.problem }
    candidates.push({ ...candidate, refs: refs.ids })
  }
  return { plan: { ...proposal, factCards: carded, coverage: coverage.ids, candidates }, repaired, defect: null }
}
/**
 * The first concrete defect left after references resolve. A plan may legitimately carry coverage
 * without candidates (an analyzed no-op), so candidates are never required here.
 * @returns {string|null} the refusal text, or null when the plan may be frozen.
 */
function planDefect(proposal, snapshot, userSkills = new Set()) {
  const known = new Map((snapshot?.refs ?? []).map(ref => [ref.id, ref]))
  if (!proposal || !Array.isArray(proposal.factCards) || !Array.isArray(proposal.coverage) || !Array.isArray(proposal.candidates) || !proposal.coverage.length) return 'Plan needs factCards/coverage/candidates arrays and at least one coverage id (an empty candidates array is allowed)'
  const inspected = new Set(proposal.factCards.flatMap(card => card.refs))
  for (const id of proposal.coverage) {
    if (!known.has(id)) return `Coverage cites "${id}": not a frozen ref id`
    if (!inspected.has(id)) return `Coverage cites "${id}" which no fact card inspected; cite it on the card that read it`
  }
  for (const [index, candidate] of proposal.candidates.entries()) {
    const label = candidate?.kind === 'skill' ? `skill:${candidate.skillId ?? '?'}` : String(candidate?.kind)
    if (!['skill', 'persona'].includes(candidate?.kind)) return `Candidate #${index} needs kind "skill" or "persona"`
    if (!Array.isArray(candidate.refs) || !candidate.refs.length) return `Candidate #${index} (${label}) has no refs array; a candidate must cite covered ids, e.g. ${proposal.coverage[0]}`
    for (const id of candidate.refs) if (!proposal.coverage.includes(id)) return `Candidate #${index} cites "${id}" which is not in coverage`
    if (candidate.kind === 'skill' && (!candidate.skillId || !candidate.entry || !(candidate.expectedDigest === null || typeof candidate.expectedDigest === 'string' && DIGEST.test(candidate.expectedDigest)))) return `Candidate #${index} (${label}) needs skillId, entry and expectedDigest (null for a new skill)`
    // A user-owned skill cannot be published under its own name; refusing here saves the human a review
    // of a candidate that could never go live.
    if (candidate.kind === 'skill' && userSkills.has(candidate.skillId)) return `Candidate #${index} (${label}) targets a user-owned skill; a Dream may only create a new name or change a harness-owned skill`
    if (candidate.kind === 'persona' && (!candidate.files || !Number.isInteger(candidate.expectedBaseRevision) || !candidate.expectedDraftDigest || typeof candidate.summary !== 'string' || !candidate.summary.trim())) return `Candidate #${index} (${label}) needs summary, files and baseline revision/digest`
  }
  const skills = proposal.candidates.filter(candidate => candidate.kind === 'skill').map(candidate => candidate.skillId)
  if (new Set(skills).size !== skills.length) return `A Dream plan may update each skill only once: ${skills.find((id, index) => skills.indexOf(id) !== index)}`
  return null
}

export function createDreamService({ home, ctx, env = process.env, now = () => Date.now(), fetchImpl = fetch, scan = options => scanDreamEvidence(ctx, options), owner = (name, path, body) => callComponent({ home, name, path, body }), launch, abandon = async () => {} }) {
  let journal, subjectId
  const operations = new Map()
  async function serialized(key, operation) {
    const previous = operations.get(key) ?? Promise.resolve()
    const pending = previous.catch(() => {}).then(operation)
    operations.set(key, pending)
    try { return await pending } finally { if (operations.get(key) === pending) operations.delete(key) }
  }
  const ready = async () => { subjectId ??= await resolveSubject({ env, webServer: ctx.webServer, fetchImpl }); journal ??= new DreamJournal(home, subjectId); return journal }
  const timestamp = () => new Date(now()).toISOString()
  /**
   * Record a scheduled check that threw. Without this the failure only reached `ctx.logger.warn`, so a check that had
   * been failing for days was visible only by comparing the manifest's timestamps by hand.
   */
  const failure = error => ({ at: timestamp(), message: String(error?.message ?? error), consecutive: 0 })
  const recordFailure = async error => {
    if (!journal) return
    await journal.update(state => {
      const previous = state.lastMaintenanceError
      state.lastMaintenanceError = { ...failure(error), consecutive: (previous?.consecutive ?? 0) + 1 }
      return null
    })
  }
  /** Clear the failure record after a check that did not throw; a healthy schedule keeps no record. */
  const clearFailure = async () => {
    if (!journal) return
    const state = await journal.read()
    if (!state.lastMaintenanceError) return
    await journal.update(current => { delete current.lastMaintenanceError; return null })
  }
  async function status() {
    await ready()
    const state = await journal.read()
    // The journal records the request; the owner records what a human approved.
    // Merge the live publications so a run stops looking unresolved once the
    // panel has promoted its candidate.
    let publications = []
    try { const live = await owner('harness', '/status', {}); publications = Array.isArray(live) ? live : [] } catch { publications = [] }
    const runs = state.runs.map(run => ({
      ...run,
      candidates: (run.candidates ?? []).map(candidate => {
        const published = candidate.ownerRef?.skillId ? publications.find(item => item.skillId === candidate.ownerRef.skillId) : undefined
        if (!published || published.bundleDigest !== candidate.ownerRef?.bundleDigest) return candidate
        return { ...candidate, status: 'published', publication: { publicationId: published.publicationId, version: published.version, decisionDigest: published.decisionDigest } }
      }),
    }))
    return { ok: true, subjectId, ...state, runs }
  }
  async function config(patch) {
    await ready()
    return journal.update(state => {
      for (const [key, value] of Object.entries(patch ?? {})) {
        if (!(key in DREAM_DEFAULTS)) refuse(`Unknown Dream setting ${key}`)
        if (key === 'enabled' ? typeof value !== 'boolean' : !Number.isFinite(value) || value < 1 || value > (key === 'cooldownHours' ? 8760 : 100000) || (key !== 'cooldownHours' && !Number.isInteger(value))) refuse(`Invalid Dream setting ${key}`)
        state.config[key] = value
      }
      return { ok: true, config: state.config }
    })
  }
  /** A Session title that reads like a moment in local time, e.g. `自动精炼 2026-11-13 03:15`. */
  function stampOf(iso) {
    const at = new Date(iso), pad = value => String(value).padStart(2, '0')
    return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`
  }
  /** The Workspace the Session is attached to: the first source session's, or the registry's first. */
  function workspacePathOf(item) {
    const source = (item.snapshot?.sessions ?? []).find(session => session.workspace)?.workspace
    return source ?? ctx.get('workspaceRegistry')?.list()?.[0]?.path
  }
  async function request({ mode = 'manual', sessionId, crossSession = false, instructions = '' } = {}) {
    if (!['automatic', 'manual'].includes(mode)) refuse('Invalid Dream mode')
    if (typeof instructions !== 'string' || instructions.length > 8000) refuse('Refine instructions must be text up to 8000 characters')
    if (mode === 'manual' && !crossSession && !sessionId) refuse('Manual refine requires current sessionId or explicit crossSession')
    if (!launch) refuse('Dream Session launcher unavailable')
    await ready()
    if (mode === 'automatic') {
      // The early check runs before a scan, so it must report only what it actually knows: writing its
      // zero counts would leave the panel showing "0 sessions" for a gate it never measured.
      const early = dreamGate(await journal.read(), { refs: [] }, now())
      if (['disabled', 'cooldown', 'cooldown_empty'].includes(early.reason)) return journal.update(state => {
        state.lastCheck = { at: early.at, eligible: false, reason: early.reason }
        return { skipped: true, reason: early.reason }
      })
    }
    const snapshot = await scan({ sessionId, crossSession: mode === 'automatic' || crossSession })
    const created = await journal.update(state => {
      const gate = dreamGate(state, snapshot, now()); state.lastCheck = gate
      if (mode === 'automatic' && !gate.eligible) return { skipped: true, reason: gate.reason }
      // One refinement at a time: a request still inside its deadline holds the gate whatever its
      // snapshot, so two ticks can never own two Sessions over the same evidence.
      if (state.requests.some(item => inFlight(item, state, now()))) return { skipped: true, reason: 'in_progress' }
      const consumed = new Set(state.consumed)
      snapshot.refs = snapshot.refs.filter(ref => !consumed.has(ref.id))
      snapshot.sessions = snapshot.sessions.filter(session => snapshot.refs.some(ref => ref.sessionId === session.sessionId))
      if (!snapshot.refs.length) return { skipped: true, reason: 'insufficient_evidence' }
      const bounded = boundSnapshot(snapshot, state.config)
      snapshot.refs = bounded.refs
      snapshot.sessions = bounded.sessions
      const snapshotDigest = hash(snapshot)
      const instructionsDigest = hash(instructions)
      // Deduplication answers "this work already exists", so only a live or finished request may
      // answer it. A failed/timed-out request over the same unconsumed evidence must be rebuilt,
      // otherwise every retry click returns the dead request and reads as "nothing happens".
      const reusable = ['launching', 'running', 'completed', 'completed_empty', 'completed_rejected', 'completed_no_execute']
      const existing = state.requests.find(item => item.snapshotDigest === snapshotDigest && item.instructionsDigest === instructionsDigest && item.mode === mode && reusable.includes(item.status))
      if (existing) return { ...existing, reused: true }
      const item = { id: `dream_${randomUUID()}`, mode, sessionId, crossSession, status: 'launching', agentSessionId: null, snapshotDigest, instructionsDigest, snapshot, createdAt: timestamp(), deadlineAt: new Date(now() + DREAM_RUN_TIMEOUT_MS).toISOString() }
      state.requests.push(item); state.lastAttemptAt = item.createdAt
      return item
    })
    if (created.skipped || created.reused) return created
    const text = `Use the diva-dream skill. Refine source evidence request ${created.id}. This Session has no shell or file tools: drive the run with the dream_refine tool (claim, evidence, baseline, plan, execute, status). Read the frozen material in pages, create per-session fact cards with immutable refs, synthesize across sessions, then submit the plan with dream_refine plan. Persona changes create user-review proposals; skill changes become owner candidates that a human approves in the panel. Report blocked infrastructure honestly. No self-evolution outside this request.${instructions ? `\nUser refine focus (does not change publication authority): ${instructions}` : ''}`
    let launched
    try {
      const workspacePath = workspacePathOf(created)
      if (!workspacePath) refuse('No registered Workspace can host the Dream Session')
      launched = await launch({ requestId: created.id, workspacePath, title: `${mode === 'automatic' ? '自动精炼' : '手动精炼'} ${stampOf(created.createdAt)}`, prompt: text })
    } catch (error) {
      await journal.update(state => {
        const item = state.requests.find(item => item.id === created.id)
        if (!item) return null
        item.status = 'failed'; item.lastError = String(error?.message ?? error)
        return null
      })
      throw error
    }
    return journal.update(state => {
      const item = state.requests.find(item => item.id === created.id)
      if (!item) return null
      item.agentSessionId = launched.sessionId; item.status = 'running'; delete item.lastError
      return item
    })
  }
  /**
   * Authorize one Dream operation against the journal. A Session call is bound by its own id; an owner
   * callback passes only `requestId`, and the frozen-plan match below is what proves it may stage.
   * Every owner call re-authorizes, so a candidate can never outlive the plan that produced it.
   */
  async function authorize({ sessionId, subjectId: requestedSubject, requestId, scope, skillId, entryDigest, expectedDigest, evidenceRefs, filesDigest, expectedBaseRevision, expectedDraftDigest, evidenceIds, summary } = {}) {
    await ready()
    if (requestedSubject && requestedSubject !== subjectId) refuse('Dream subject mismatch')
    const state = await journal.read()
    // A Session call is bound by its own id; an owner callback has no Session and names its scope.
    if (!sessionId && !scope) refuse('Dream authorization requires a Session or an owner scope')
    const item = sessionId
      ? state.requests.find(candidate => candidate.agentSessionId === sessionId && (!requestId || candidate.id === requestId))
      : state.requests.find(candidate => candidate.id === requestId)
    if (!item) refuse('No Dream request owns this call')
    if (requestId && item.id !== requestId) refuse('Dream request mismatch')
    if (item.status !== 'running') {
      // A closed request whose run already settled answers with that outcome, not with "not running".
      const finished = state.runs.find(candidate => candidate.requestId === item.id)
      refuse(finished && terminal(finished) ? 'Dream run already settled' : 'Dream request is not running')
    }
    const run = state.runs.find(run => run.requestId === item.id)
    if (scope === 'skill:stage') {
      const index = run?.plan?.candidates.findIndex(candidate => candidate.kind === 'skill' && candidate.skillId === skillId && candidate.entryDigest === entryDigest && candidate.expectedDigest === expectedDigest)
      if (index === undefined || index < 0) refuse('Exact skill entry absent from frozen Dream plan')
      const plannedRefs = run.plan.candidates[index].refs.map(id => item.snapshot.refs.find(ref => ref.id === id))
      const canonicalRefs = refs => assetDigest([...refs].sort((a, b) => String(a?.id).localeCompare(String(b?.id))))
      if (!Array.isArray(evidenceRefs) || canonicalRefs(evidenceRefs) !== canonicalRefs(plannedRefs)) refuse('Skill evidence provenance does not match frozen source references')
      if (terminal(run)) refuse('Dream run already settled')
    } else if (scope?.startsWith('skill:')) refuse('Skill publication is decided by a human in the owner panel, not by this request')
    if (scope === 'persona:stage') {
      const exact = run?.plan?.candidates.some(candidate => candidate.kind === 'persona' && candidate.filesDigest === filesDigest && candidate.expectedBaseRevision === expectedBaseRevision && candidate.expectedDraftDigest === expectedDraftDigest && candidate.summaryDigest === hash(summary ?? '') && hash([...new Set(candidate.refs)].sort()) === hash([...new Set(evidenceIds ?? [])].sort()))
      if (!exact || terminal(run)) refuse('Exact persona candidate absent from active frozen Dream plan')
    }
    return { authorized: true, requestId: item.id, runId: run?.id, subjectId }
  }
  /**
   * The terminal run a settled request already owns. A repeated plan/execute call must report that
   * outcome ("already immutable" / "already settled") instead of "the request is not running", which is
   * what a caller sees once the request itself has been closed.
   */
  async function settledFor({ sessionId, requestId } = {}) {
    await ready()
    const state = await journal.read()
    const item = state.requests.find(entry => (requestId && entry.id === requestId) || (!requestId && sessionId && entry.agentSessionId === sessionId))
    if (!item) return null
    const run = state.runs.find(entry => entry.requestId === item.id)
    return run && terminal(run) ? run : null
  }

  async function claim(body) {
    const auth = await authorize(body)
    return journal.update(state => {
      let run = state.runs.find(run => run.requestId === auth.requestId)
      if (!run) { run = { id: `run_${randomUUID()}`, requestId: auth.requestId, phase: 'planning', coverage: [], candidates: [], steps: 0, refsRead: 0, createdAt: timestamp(), deadlineAt: new Date(now() + DREAM_RUN_TIMEOUT_MS).toISOString() }; state.runs.push(run) }
      run.steps = stepCount(run, body)
      const request = state.requests.find(item => item.id === auth.requestId)
      // What kind of material this run holds, captured while the snapshot is still here.
      if (!run.signals) run.signals = countSignals(request?.snapshot?.refs)
      return { run, request }
    })
  }
  async function evidence(body) {
    const auth = await authorize(body), state = await journal.read(), item = state.requests.find(item => item.id === auth.requestId)
    const persistence = ctx.get('sessionPersistence'), result = []
    for (const source of item.snapshot.sessions) {
      const handle = await persistence.open(source.sessionId, 'read')
      try {
        const { events } = await handle.read(0, source.upperBound)
        if (hash(events) !== source.digest) refuse('Frozen source log digest mismatch')
        const refs = item.snapshot.refs.filter(ref => ref.sessionId === source.sessionId)
        result.push({ ...source, facts: refs.map(ref => {
          const event = events[ref.seq]
          const sourceCall = event.type === 'tool/result' ? events.find(candidate => candidate.type === 'tool/call' && candidate.data.callId === event.data.message.toolCallId) : undefined
          return { ref, event, ...(sourceCall ? { sourceCall } : {}) }
        }) })
      } finally { await handle.close() }
    }
    await journal.update(state => { const run = state.runs.find(run => run.requestId === item.id); if (!run) refuse('Claim run first'); run.snapshotReadAt = timestamp(); run.steps = stepCount(run, body); return null })
    return { requestId: item.id, snapshotDigest: item.snapshotDigest, sessions: result }
  }
  async function plan(body) {
    if (await settledFor(body)) refuse('Completed Dream plans are immutable')
    const auth = await authorize(body)
    const userSkills = new Set((await catalogEntries()).filter(skill => skill.owner === 'user').map(skill => skill.id))
    /** The normalized proposal the run froze, so staging sends the same ids the plan recorded. */
    let proposal
    const frozen = await journal.update(state => {
      const run = state.runs.find(run => run.requestId === auth.requestId)
      if (!run) refuse('Claim run first')
      if (terminal(run)) refuse('Completed Dream plans are immutable')
      if (!run.snapshotReadAt) refuse('Read the frozen evidence before planning')
      const item = state.requests.find(item => item.id === auth.requestId)
      const resolved = resolvePlanRefs(body.plan, item.snapshot)
      if (resolved.defect) refuse(resolved.defect)
      proposal = resolved.plan
      const repaired = resolved.repaired
      const defect = planDefect(proposal, item.snapshot, userSkills)
      if (defect) refuse(defect)
      const digest = hash(proposal)
      if (run.planDigest && run.planDigest !== digest) refuse('Plan is frozen; create another authorized request to change it')
      run.plan = {
        factCards: proposal.factCards.map(card => ({ sessionId: card.sessionId, refs: card.refs, digest: hash(card) })),
        coverage: proposal.coverage,
        candidates: proposal.candidates.map(candidate => ({
          kind: candidate.kind, ...(candidate.skillId ? { skillId: candidate.skillId } : {}), refs: candidate.refs, candidateDigest: hash(candidate),
          ...(candidate.kind === 'skill' ? { entryDigest: assetDigest(candidate.entry), expectedDigest: candidate.expectedDigest } : {}),
          ...(candidate.kind === 'persona' ? { filesDigest: hash(Object.fromEntries(Object.keys(candidate.files).sort().map(key => [key, candidate.files[key]]))), expectedBaseRevision: candidate.expectedBaseRevision, expectedDraftDigest: candidate.expectedDraftDigest, summaryDigest: hash(candidate.summary ?? '') } : {}),
        })),
      }
      run.planDigest = digest
      if (repaired) run.planRepairs = repaired
      // An analyzed no-op is a conclusion, not an escape hatch: every session in the snapshot must be
      // either carded or explicitly deferred with a reason, so "nothing to change" has to be shown.
      if (!proposal.candidates.length) {
        const deferred = new Map()
        for (const entry of (Array.isArray(proposal.deferred) ? proposal.deferred : [])) {
          const reason = typeof entry?.reason === 'string' ? entry.reason.trim() : ''
          if (typeof entry?.sessionId === 'string' && reason) deferred.set(entry.sessionId, reason)
        }
        const carded = new Set(proposal.factCards.map(card => card.sessionId))
        const missing = item.snapshot.sessions.map(session => session.sessionId).filter(id => !carded.has(id) && !deferred.has(id))
        if (missing.length) refuse(`Empty plan must account for every session: cite a fact card or add a deferred entry for ${missing.join(', ')}`)
        if (Number.isInteger(body.readRefs) && body.readRefs >= 0) run.refsRead = body.readRefs
      run.steps = stepCount(run, body)
      run.phase = 'completed_empty'; run.completedAt = timestamp(); run.deferred = deferred.size
        // The shorter empty cycle starts here; the long one stays for runs that actually produced work.
        state.lastEmptyAt = run.completedAt; state.consecutiveFailures = 0
        run.coverage = [...new Set([...run.coverage, ...proposal.coverage])]
        state.consumed = [...new Set([...state.consumed, ...proposal.coverage])]
        stripSnapshot(item)
        item.status = 'completed_empty'; item.completedAt = run.completedAt
        run.metrics = runMetrics(run, item)
        return run
      }
      if (Number.isInteger(body.readRefs) && body.readRefs >= 0) run.refsRead = body.readRefs
      run.steps = stepCount(run, body)
      run.phase = 'staging'; run.planAt = timestamp()
      return run
    })
    if (!frozen.plan.candidates.length) {
      const item = (await journal.read()).requests.find(entry => entry.id === auth.requestId)
      await recordTokens(auth.requestId, item?.agentSessionId)
      return frozen
    }
    const item = (await journal.read()).requests.find(item => item.id === auth.requestId)
    for (let index = 0; index < proposal.candidates.length; index++) {
      const candidate = proposal.candidates[index], key = `${frozen.id}:${index}`
      const prior = (await journal.read()).runs.find(run => run.id === frozen.id).candidates[index]
      if (prior?.ownerCandidateId) continue
      await authorize(body)
      try {
        // The owner re-authorizes against Evolution with the same request id, so the run that
        // staged the candidate is the run the plan was frozen for.
        const staged = candidate.kind === 'skill'
          ? await owner('harness', '/candidates', { ...candidate, subjectId, requestId: auth.requestId, evidenceRefs: candidate.refs.map(id => item.snapshot.refs.find(ref => ref.id === id)), idempotencyKey: key })
          : await owner('laputa', '/candidates/stage', { ...candidate, subjectId, requestId: auth.requestId, evidenceIds: candidate.refs, idempotencyKey: key })
        if (!staged?.candidateId) refuse('Owner did not return a candidate receipt')
        const ownerRef = Object.fromEntries(['candidateId', 'skillId', 'bundleDigest', 'baselineDigest', 'candidateDigest', 'personaId', 'baseRevision', 'status'].filter(key => staged[key] !== undefined).map(key => [key, staged[key]]))
        await updateRun(frozen.id, run => { run.candidates[index] = { kind: candidate.kind, refs: candidate.refs, status: 'staged', idempotencyKey: key, ownerCandidateId: staged.candidateId, ownerRef } })
      } catch (error) {
        await updateRun(frozen.id, run => { run.phase = 'blocked'; run.lastError = String(error.message ?? error) })
        throw error
      }
    }
    return updateRun(frozen.id, run => { run.phase = 'planned'; delete run.lastError })
  }
  async function updateRun(id, change) { return journal.update(state => { const run = state.runs.find(run => run.id === id); change(run, state); return run }) }
  async function execute(body) {
    const settled = await settledFor(body)
    if (settled) return settled
    const auth = await authorize(body)
    let state = await journal.read(), run = state.runs.find(run => run.requestId === auth.requestId)
    if (!run?.plan) refuse('Frozen plan required before execute')
    if (terminal(run)) return run
    await updateRun(run.id, r => {
      r.steps = stepCount(r, body)
      r.phase = 'awaiting_review'
    })
    for (let index = 0; index < run.plan.candidates.length; index++) {
      const candidate = run.plan.candidates[index], key = `${run.id}:${index}`
      let current = (await journal.read()).runs.find(r => r.id === run.id).candidates[index]
      if (current && ['published', 'pending_review', 'rejected'].includes(current.status)) continue
      await authorize(body)
      try {
        current ??= { kind: candidate.kind, refs: candidate.refs, status: 'staging', idempotencyKey: key }
        await updateRun(run.id, r => { r.candidates[index] = current })
        if (!current.ownerCandidateId) refuse('Candidate staging incomplete; retry the frozen plan')
        // Both kinds stop here: person changes and skill changes alike wait for
        // the human decision in its owner panel. Nothing is applied on this path.
        current.status = 'pending_review'
        delete current.error
      } catch (error) { current = { ...current, kind: candidate.kind, refs: candidate.refs, status: 'blocked', error: String(error.message ?? error) } }
      await updateRun(run.id, (r, s) => {
        r.candidates[index] = current
        if (['published', 'pending_review', 'rejected'].includes(current.status)) {
          r.coverage = [...new Set([...r.coverage, ...candidate.refs])]; s.consumed = [...new Set([...s.consumed, ...candidate.refs])]
          if (current.status === 'published') s.lastPublishedAt = timestamp()
        }
      })
    }
    const settledRun = await updateRun(run.id, (r, s) => {
      const item = s.requests.find(entry => entry.id === r.requestId)
      if (r.candidates.some(candidate => candidate.status === 'blocked')) {
        r.phase = 'blocked'; r.completedAt = timestamp()
        s.lastFailedAt = r.completedAt; s.consecutiveFailures = (s.consecutiveFailures ?? 0) + 1
        if (item) { item.status = 'failed'; item.completedAt = r.completedAt; stripSnapshot(item) }
        r.metrics = runMetrics(r, item)
        return
      }
      r.phase = r.candidates.length && r.candidates.every(candidate => candidate.status === 'rejected') ? 'completed_rejected' : 'completed'
      r.completedAt = timestamp(); s.lastCompletedAt = r.completedAt; s.consecutiveFailures = 0
      r.coverage = [...new Set([...r.coverage, ...r.plan.coverage])]; s.consumed = [...new Set([...s.consumed, ...r.coverage])]
      if (item) { item.status = r.phase === 'completed_rejected' ? 'completed_rejected' : 'completed'; item.completedAt = r.completedAt; stripSnapshot(item) }
      r.metrics = runMetrics(r, item)
    })
    const finished = (await journal.read()).requests.find(entry => entry.id === settledRun.requestId)
    await recordTokens(settledRun.requestId, finished?.agentSessionId)
    return settledRun
  }
  let catalogCache = { at: 0, value: [] }
  /** Installed skills as `{id, description}`. Cached for a minute: it is a directory listing, not state. */
  async function knownSkills() {
    if (now() - catalogCache.at < 60000) return catalogCache.value
    const directory = join(home, 'skills')
    const entries = []
    let names = []
    try { names = await readdir(directory, { withFileTypes: true }) } catch { names = [] }
    for (const entry of names.slice(0, 200)) {
      if (!entry.isDirectory()) continue
      let description = ''
      try {
        const text = await readFile(join(directory, entry.name, 'SKILL.md'), 'utf8')
        const line = /^description:\s*(.+)$/m.exec(text)
        description = (line?.[1] ?? '').trim().replace(/^["']|["']$/g, '').slice(0, 120)
      } catch { continue }
      entries.push({ id: entry.name, description })
    }
    catalogCache = { at: now(), value: entries }
    return entries
  }

  /**
   * The catalog a plan reads: every installed directory, with the ones the skill owner has published
   * marked `harness`. Both kinds live under `$DSH_HOME/skills`, so the directory alone cannot tell them
   * apart — and getting that wrong either blocks patching our own skills or lets a plan shadow a
   * hand-written one.
   */
  async function catalogEntries() {
    const installed = await knownSkills()
    let published = []
    try { published = await owner('harness', '/status', {}) } catch { published = [] }
    const owned = new Set((Array.isArray(published) ? published : []).map(row => row?.skillId).filter(Boolean))
    return installed.map(entry => ({ ...entry, owner: owned.has(entry.id) ? 'harness' : 'user' }))
  }

  /**
   * Sum the refinement Session's token usage into the run's metrics. The field only exists in the session
   * log, so a missing or unreadable log records nothing rather than a fabricated zero.
   */
  async function recordTokens(requestId, agentSessionId) {
    if (!requestId || !agentSessionId) return
    const persistence = ctx.get('sessionPersistence')
    let tokens = null
    try {
      const handle = await persistence?.open(agentSessionId, 'read')
      if (handle) {
        try {
          const { events } = await handle.read()
          const sum = { input: 0, output: 0, cacheRead: 0 }
          for (const event of events ?? []) {
            if (event?.type !== 'assistant/message') continue
            const usage = event.data?.usage
            if (!usage) continue
            sum.input += Number(usage.inputTokens ?? 0)
            sum.output += Number(usage.outputTokens ?? 0)
            sum.cacheRead += Number(usage.cacheReadTokens ?? 0)
          }
          if (sum.input || sum.output) tokens = sum
        } finally { await handle.close?.() }
      }
    } catch { tokens = null }
    if (!tokens) return
    await journal.update(state => {
      const run = state.runs.find(entry => entry.requestId === requestId)
      if (!run) return null
      run.metrics = {
        ...(run.metrics ?? {}), tokens,
        ...(run.completedAt ? { elapsedMs: Math.max(0, Date.parse(run.completedAt) - Date.parse(run.createdAt)) } : {}),
      }
      return null
    })
  }

  /**
   * Settle the run a Session was working on the moment that Session reports it failed. Without this a
   * Session that died at step three held the only refinement slot until the two-hour deadline and was
   * then recorded as a timeout — which reads as "the model is slow" instead of "the run crashed".
   */
  async function failSession(sessionId, message) {
    if (!sessionId) return null
    await ready()
    const failed = await journal.update(state => {
      const item = state.requests.find(entry => entry.agentSessionId === sessionId && ['launching', 'running'].includes(entry.status))
      if (!item) return null
      const at = timestamp()
      item.status = 'failed'; item.completedAt = at; item.lastError = String(message || 'Dream Session failed')
      state.lastFailedAt = at; state.consecutiveFailures = (state.consecutiveFailures ?? 0) + 1
      const run = state.runs.find(entry => entry.requestId === item.id)
      if (run && live(run)) { run.phase = 'blocked'; run.completedAt = at; run.lastError = item.lastError }
      stripSnapshot(item)
      if (run) run.metrics = runMetrics(run, item)
      return { requestId: item.id, at }
    })
    if (failed?.requestId) {
      await abandon(failed.requestId)
      await recordTokens(failed.requestId, sessionId)
    }
    return failed
  }

  /** Settle requests that outlived their deadline, so a stuck Session cannot hold the gate or a model slot. */
  async function maintain() {
    await ready()
    const settled = await journal.update(state => {
      const results = []
      // An accepted plan that never got its `execute` call is not a stuck Session: settle it after a
      // short grace instead of holding the only refinement slot until the two-hour deadline.
      for (const run of state.runs) {
        // plan() settles into 'planned' once every candidate is staged; 'staging' is the same window
        // while the owner calls are still running. Both mean a plan exists and execute was never called.
        if (!live(run) || !['staging', 'planned'].includes(run.phase) || !run.planAt) continue
        if (now() - Date.parse(run.planAt) < DREAM_EXECUTE_GRACE_MS) continue
        const item = state.requests.find(entry => entry.id === run.requestId)
        run.phase = 'planned_no_execute'; run.completedAt = timestamp()
        run.lastError = 'Plan was accepted but execute was never called'
        state.lastFailedAt = run.completedAt; state.consecutiveFailures = (state.consecutiveFailures ?? 0) + 1
        if (item) {
          item.status = 'completed_no_execute'; item.completedAt = run.completedAt; item.lastError = run.lastError
          stripSnapshot(item)
        }
        run.metrics = runMetrics(run, item)
        results.push({ requestId: run.requestId, reason: 'planned_no_execute' })
      }
      const expired = state.requests.filter(item => ['launching', 'running'].includes(item.status) && item.deadlineAt && Date.parse(item.deadlineAt) <= now()).map(item => {
        const run = state.runs.find(run => run.requestId === item.id)
        // A run that settled before its deadline ends the request with its own outcome: reaching the
        // deadline is not a failure once the refinement already finished.
        if (run && terminal(run)) {
          item.status = run.phase === 'completed_rejected' ? 'completed_rejected' : run.phase === 'completed_empty' ? 'completed_empty' : 'completed'
          item.completedAt = run.completedAt ?? timestamp()
          delete item.lastError
          stripSnapshot(item)
          return null
        }
        item.status = 'timed_out'; item.timedOutAt = timestamp(); item.lastError = 'Dream run did not finish before its deadline'
        state.lastFailedAt = item.timedOutAt; state.consecutiveFailures = (state.consecutiveFailures ?? 0) + 1
        if (run && live(run)) { run.timedOutAt = item.timedOutAt; run.phase = 'blocked'; run.lastError = item.lastError }
        stripSnapshot(item)
        if (run) run.metrics = runMetrics(run, item)
        return item.id
      }).filter(requestId => requestId !== null)
      for (const requestId of expired) results.push({ requestId, reason: 'timed_out' })
      return results
    })
    const requests = (await journal.read()).requests
    for (const entry of settled) {
      await abandon(entry.requestId)
      await recordTokens(entry.requestId, requests.find(item => item.id === entry.requestId)?.agentSessionId)
    }
    return { timedOut: settled.filter(entry => entry.reason === 'timed_out').map(entry => entry.requestId), settled }
  }
  /** Check eligibility once and, when it is met, launch a refinement Session; a refusal is journaled on `lastCheck`. */
  async function startup() {
    try { return await request({ mode: 'automatic', crossSession: true }) }
    catch (error) {
      if (journal) await journal.update(state => { state.lastCheck = { at: timestamp(), eligible: false, reason: 'startup_failed', error: String(error.message ?? error) }; return null })
      throw error
    }
  }
  /** One scheduled check: settle expired requests, then check eligibility, journaling any throw so the panel can report it. */
  async function checked() {
    try {
      await maintain()
      await startup()
      await clearFailure()
    } catch (error) {
      await recordFailure(error)
      throw error
    }
  }
  return { status, config, request, authorize, claim, evidence, maintain, startup, checked, failSession,
    plan: body => serialized(body.requestId ?? body.sessionId, () => plan(body)), execute: body => serialized(body.requestId ?? body.sessionId, () => execute(body)),
    // An empty body keeps this a POST: the Laputa internal channel only serves POST,
    // and a body-less callComponent would arrive as GET and be refused as unknown.
    // A plan that cannot see the installed skills proposes names that already exist, and the owner then
    // refuses the publication *after* a human approved it. The catalog is read-only and bounded.
    baseline: async body => {
      await authorize(body)
      const [persona, skills] = await Promise.all([owner('laputa', '/baseline', {}), owner('harness', '/status', {})])
      return { persona, skills, catalog: await catalogEntries() }
    },
  }
}

// Persistence identity survives plugin reload but changes on an actual runtime restart.
const started = globalThis[Symbol.for('diva.autodream.started')] ??= new Set()
/**
 * Run the eligibility check on a schedule. DSH's Cordis fork emits no `ready` event, so the
 * launcher's `appReady` is the only sound starting point; the interval is effect-owned, so a plugin
 * reload takes it down with the fiber.
 * @param {object} ctx - the plugin context.
 * @param {object} dream - the Dream service whose `maintain` and `startup` this drives.
 * @returns {Function} the readiness hook, so a test can drive it without a real launcher.
 */
/**
 * Watch Dream Sessions and settle their run as soon as one reports an error. An effect-owned listener, so
 * a plugin reload takes it down with the fiber and a reloaded session never leaves a zombie request.
 * @param {object} ctx - the plugin context.
 * @param {object} dream - the Dream service whose `failSession` this drives.
 * @returns {Function} the effect disposer factory, so a test can drive it without a real host.
 */
export function startDreamWatcher(ctx, dream) {
  const watch = () => ctx.on?.('session/event', (session, event) => {
    const id = String(session?.id ?? '')
    if (!id.startsWith('dream-') || event?.type !== 'turn/end' || event.data?.reason?.kind !== 'error') return
    const message = event.data?.reason?.error?.message ?? 'Dream Session ended with an error'
    void dream.failSession(id, String(message)).catch(error => ctx.logger?.warn?.(`AutoDream session failure: ${error.message}`))
  })
  return ctx.effect?.(watch, 'autodream: settle a failed Dream Session') ?? watch()
}

export function startDreamSchedule(ctx, dream) {
  const warn = (what, error) => ctx.logger?.warn?.(`AutoDream ${what}: ${error.message}`)
  // The service journals each failed check itself, so the timer only has to log; `checked` keeps one record per tick.
  const tick = () => { void dream.checked().catch(error => warn('maintenance', error)) }
  const launch = () => {
    const identity = ctx.get('sessionPersistence')?.identity
    if (!identity || started.has(identity)) return
    started.add(identity)
    ctx.effect?.(() => { const timer = setInterval(tick, DREAM_CHECK_INTERVAL_MS); timer.unref?.(); return () => clearInterval(timer) }, 'autodream: periodic eligibility check')
    tick()
  }
  const ready = ctx.get('appReady')
  if (ready?.onReady) {
    const cancel = ready.onReady(launch)
    ctx.effect?.(() => cancel, 'autodream: application startup readiness')
  }
  return launch
}
