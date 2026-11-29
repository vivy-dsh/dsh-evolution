/**
 * AutoDream domain state. Evolution owns the whole chain: the eligibility gate, the frozen snapshot,
 * the refinement Session (`dream-session.mjs` creates it the way upstream's webhook path does) and the
 * journal every later call is authorized against. No admission pipeline sits in front of it.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile, rename, rm, open } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { resolveSubject } from '../../_shared/subject.mjs'
import { callComponent } from '../../_shared/ipc.mjs'

export const DREAM_DEFAULTS = Object.freeze({ enabled: true, cooldownHours: 24, minSessions: 5, minPrimaryEvents: 10 })
/** How often the schedule re-reads the gate. The early gate is one journal read, so a tick is cheap. */
export const DREAM_CHECK_INTERVAL_MS = 15 * 60 * 1000
/** How long one refinement may run before it stops holding the gate: a stuck Session, not a retry loop. */
export const DREAM_RUN_TIMEOUT_MS = 2 * 60 * 60 * 1000
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
// Must match the SkillOwner's assetDigest wire contract.
const assetDigest = value => {
  const canonical = v => Array.isArray(v) ? v.map(canonical) : v !== null && typeof v === 'object'
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, canonical(x)])) : v
  return hash(canonical(value))
}
const clone = value => structuredClone(value)
function refuse(message, code = 'EVOLUTION_DREAM_REFUSED') { throw Object.assign(new Error(message), { code }) }
const terminal = run => ['completed', 'completed_rejected'].includes(run.phase)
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
  constructor(home, subjectId) { this.dir = join(home, 'evolution', 'dream', subjectId); this.file = join(this.dir, 'manifest.json') }
  async read() {
    try {
      const value = JSON.parse(await readFile(this.file, 'utf8'))
      if (value.version !== 1) refuse('Unsupported Dream manifest version')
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
    refs.push({ id: `event:${digest}`, sessionId, workspace, seq: event.seq, digest, type: event.type, ...(call ? { toolName: call.name } : {}), time: event.time })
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

export function dreamGate(state, snapshot, now = Date.now()) {
  const consumed = new Set(state.consumed), refs = snapshot.refs.filter(ref => !consumed.has(ref.id))
  const sessionCount = new Set(refs.map(ref => ref.sessionId)).size, primaryEventCount = refs.length
  // A completed run starts the cooldown, and so does a failed attempt: otherwise a run that dies
  // without completing would be retried by the next tick for as long as the process lives.
  const anchor = [state.lastCompletedAt, state.lastAttemptAt].filter(Boolean).sort().at(-1)
  let reason = 'eligible'
  if (!state.config.enabled) reason = 'disabled'
  else if (anchor && now - Date.parse(anchor) < state.config.cooldownHours * 3600000) reason = 'cooldown'
  else if (sessionCount < state.config.minSessions) reason = 'insufficient_sessions'
  else if (primaryEventCount < state.config.minPrimaryEvents) reason = 'insufficient_evidence'
  return { at: new Date(now).toISOString(), eligible: reason === 'eligible', reason, sessionCount, primaryEventCount }
}

/** An event digest is 64 lowercase hex; a ref id is exactly `event:` plus that digest. */
const DIGEST = /^[a-f0-9]{64}$/
/**
 * Rewrite `event:<seq>:<digest>` to `event:<digest>` when the digest names a frozen ref. The sequence
 * number is how a listing numbers events, never part of the id, so a reader that copies it back is
 * repaired instead of rejected; anything whose digest is not frozen keeps its shape and gets reported.
 */
const canonicalRef = (id, known) => {
  const match = typeof id === 'string' ? /^event:\d+:(.+)$/.exec(id) : null
  return match && known.has(`event:${match[1]}`) ? `event:${match[1]}` : id
}
/** One plan with every citable id normalized, so validation and the stored digest read the same ids. */
function normalizePlanRefs(proposal, known) {
  let repaired = 0
  const refs = list => Array.isArray(list) ? list.map(id => { const next = canonicalRef(id, known); if (next !== id) repaired++; return next }) : list
  const mapped = (list, change) => Array.isArray(list) ? list.map(item => item && typeof item === 'object' ? change(item) : item) : list
  const plan = proposal && typeof proposal === 'object' ? {
    ...proposal,
    factCards: mapped(proposal.factCards, card => ({ ...card, refs: refs(card.refs) })),
    coverage: refs(proposal.coverage),
    candidates: mapped(proposal.candidates, candidate => ({ ...candidate, refs: refs(candidate.refs) })),
  } : proposal
  return { plan, repaired }
}
/**
 * The first concrete defect in a submitted plan, named precisely enough to fix that item. A plan may
 * legitimately carry coverage without candidates (an analyzed no-op), so candidates are never required.
 * @returns {string|null} the refusal text, or null when the plan may be frozen.
 */
function planDefect(proposal, snapshot) {
  const known = new Map((snapshot?.refs ?? []).map(ref => [ref.id, ref]))
  const example = sessionId => (snapshot?.refs ?? []).filter(ref => ref.sessionId === sessionId).slice(0, 2).map(ref => ref.id).join(' or ')
  if (!proposal || !Array.isArray(proposal.factCards) || !Array.isArray(proposal.coverage) || !Array.isArray(proposal.candidates) || !proposal.coverage.length) return 'Plan needs factCards/coverage/candidates arrays and at least one coverage id (an empty candidates array is allowed)'
  for (const [index, card] of proposal.factCards.entries()) {
    if (!card?.sessionId) return `Fact card #${index} needs sessionId`
    if (!Array.isArray(card.refs) || !card.refs.length) return `Fact card #${index} (session ${card.sessionId}) cites no refs; a card must cite the refs it actually read`
    for (const id of card.refs) {
      const ref = known.get(id)
      if (!ref) return `Fact card #${index} cites "${id}": not a frozen ref id. An id is exactly "event:" + 64 hex, and the seq number in evidence output is not part of it${example(card.sessionId) ? `; from ${card.sessionId} use e.g. ${example(card.sessionId)}` : ''}`
      if (ref.sessionId !== card.sessionId) return `Fact card #${index} cites "${id}" which belongs to ${ref.sessionId}, not ${card.sessionId}`
    }
  }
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
      const early = dreamGate(await journal.read(), { refs: [] }, now())
      if (['disabled', 'cooldown'].includes(early.reason)) return journal.update(state => { state.lastCheck = early; return { skipped: true, reason: early.reason } })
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
      const snapshotDigest = hash(snapshot)
      const instructionsDigest = hash(instructions)
      const existing = state.requests.find(item => item.snapshotDigest === snapshotDigest && item.instructionsDigest === instructionsDigest && item.mode === mode && item.status !== 'filtered')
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
    if (item.status !== 'running') refuse('Dream request is not running')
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
  async function claim(body) {
    const auth = await authorize(body)
    return journal.update(state => {
      let run = state.runs.find(run => run.requestId === auth.requestId)
      if (!run) { run = { id: `run_${randomUUID()}`, requestId: auth.requestId, phase: 'planning', coverage: [], candidates: [], createdAt: timestamp(), deadlineAt: new Date(now() + DREAM_RUN_TIMEOUT_MS).toISOString() }; state.runs.push(run) }
      return { run, request: state.requests.find(item => item.id === auth.requestId) }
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
    await journal.update(state => { const run = state.runs.find(run => run.requestId === item.id); if (!run) refuse('Claim run first'); run.snapshotReadAt = timestamp(); return null })
    return { requestId: item.id, snapshotDigest: item.snapshotDigest, sessions: result }
  }
  async function plan(body) {
    const auth = await authorize(body)
    /** The normalized proposal the run froze, so staging sends the same ids the plan recorded. */
    let proposal
    const frozen = await journal.update(state => {
      const run = state.runs.find(run => run.requestId === auth.requestId)
      if (!run) refuse('Claim run first')
      if (terminal(run)) refuse('Completed Dream plans are immutable')
      if (!run.snapshotReadAt) refuse('Read the frozen evidence before planning')
      const item = state.requests.find(item => item.id === auth.requestId), known = new Set(item.snapshot.refs.map(ref => ref.id))
      const { plan: normalized, repaired } = normalizePlanRefs(body.plan, known)
      proposal = normalized
      const defect = planDefect(proposal, item.snapshot)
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
      // Coverage without candidates is an analyzed no-op: nothing exists to stage, so settling here is
      // what keeps a finished refinement from holding the only slot until its deadline.
      if (!proposal.candidates.length) {
        run.phase = 'completed'; run.completedAt = timestamp()
        state.lastCompletedAt = run.completedAt
        run.coverage = [...new Set([...run.coverage, ...proposal.coverage])]
        state.consumed = [...new Set([...state.consumed, ...proposal.coverage])]
        return run
      }
      run.phase = 'staging'
      return run
    })
    if (!frozen.plan.candidates.length) return frozen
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
    const auth = await authorize(body)
    let state = await journal.read(), run = state.runs.find(run => run.requestId === auth.requestId)
    if (!run?.plan) refuse('Frozen plan required before execute')
    if (terminal(run)) return run
    await updateRun(run.id, r => { r.phase = 'awaiting_review' })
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
    return updateRun(run.id, (r, s) => {
      if (r.candidates.some(candidate => candidate.status === 'blocked')) { r.phase = 'blocked'; return }
      r.phase = r.candidates.length && r.candidates.every(candidate => candidate.status === 'rejected') ? 'completed_rejected' : 'completed'
      r.completedAt = timestamp(); s.lastCompletedAt = r.completedAt
      r.coverage = [...new Set([...r.coverage, ...r.plan.coverage])]; s.consumed = [...new Set([...s.consumed, ...r.coverage])]
    })
  }
  /** Settle requests that outlived their deadline, so a stuck Session cannot hold the gate or a model slot. */
  async function maintain() {
    await ready()
    const expired = (await journal.update(state => state.requests.filter(item => ['launching', 'running'].includes(item.status) && item.deadlineAt && Date.parse(item.deadlineAt) <= now()).map(item => {
      const run = state.runs.find(run => run.requestId === item.id)
      // A run that settled before its deadline ends the request with its own outcome: reaching the
      // deadline is not a failure once the refinement already finished.
      if (run && terminal(run)) {
        item.status = run.phase === 'completed_rejected' ? 'completed_rejected' : 'completed'
        item.completedAt = run.completedAt ?? timestamp()
        delete item.lastError
        return null
      }
      item.status = 'timed_out'; item.timedOutAt = timestamp(); item.lastError = 'Dream run did not finish before its deadline'
      if (run && live(run)) { run.timedOutAt = item.timedOutAt; run.phase = 'blocked'; run.lastError = item.lastError }
      return item.id
    }))).filter(requestId => requestId !== null)
    for (const requestId of expired) await abandon(requestId)
    return { timedOut: expired }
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
  return { status, config, request, authorize, claim, evidence, maintain, startup, checked,
    plan: body => serialized(body.requestId ?? body.sessionId, () => plan(body)), execute: body => serialized(body.requestId ?? body.sessionId, () => execute(body)),
    // An empty body keeps this a POST: the Laputa internal channel only serves POST,
    // and a body-less callComponent would arrive as GET and be refused as unknown.
    baseline: async body => { await authorize(body); return { persona: await owner('laputa', '/baseline', {}), skills: await owner('harness', '/status', {}) } },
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
