import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { DreamJournal, createDreamService, dreamGate, primaryEvidence, scanDreamEvidence, startDreamSchedule, DREAM_DEFAULTS, DREAM_RUN_TIMEOUT_MS } from '../src/dream.mjs'

const subjectId = 'subject_12345678-1234-4234-8234-123456789012'
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
function events(id) {
  return [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { id, source: { kind: 'user' }, content: [{ text: `fix ${id}` }] } },
    { seq: 2, type: 'tool/call', data: { turn: 1, callId: `call-${id}`, name: 'pwsh', arguments: '{"command":"node --test"}' } },
    { seq: 3, type: 'tool/result', data: { turn: 1, message: { toolCallId: `call-${id}`, content: 'test passed' } } },
    { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 5, type: 'turn/start', data: { turn: 2 } },
    { seq: 6, type: 'user/message', data: { id: 'active', source: { kind: 'user' } } },
  ]
}
function fixture(t, { owner, count = 5, workspace = '/registered' } = {}) {
  let subject = subjectId
  const launched = [], abandoned = [], logs = Object.fromEntries(Array.from({ length: count }, (_, i) => [`session-${i}`, events(String(i))]))
  const persistence = { identity: Symbol(), flush: async () => {}, open: async id => ({ inheritedEventCount: 0, read: async (offset = 0, length) => ({ events: logs[id].slice(offset, length === undefined ? undefined : offset + length) }), close: async () => {} }) }
  const ctx = { webServer: { port: 9999 }, get: name => name === 'sessionPersistence' ? persistence : name === 'workspaceRegistry' ? { list: () => [{ path: workspace, sessionIds: Object.keys(logs) }] } : undefined }
  const fetchImpl = async () => ({ ok: true, json: async () => ({ subjectId: subject }) })
  return mkdtemp(join(tmpdir(), 'dream-test-')).then(path => {
    const home = path; t.after(() => rm(home, { recursive: true, force: true }))
    const service = createDreamService({ home, ctx, env: { DSH_SUBJECT_ID: subjectId }, fetchImpl,
      owner: owner ?? (async () => ({})),
      launch: async request => { launched.push(request); return { sessionId: `dream-run-${launched.length}` } },
      abandon: async requestId => { abandoned.push(requestId) },
    })
    return { home, service, logs, launched, abandoned, ctx, setSubject: value => { subject = value } }
  })
}
/** Run one request up to a submitted plan, with every later call bound to its own Session. */
async function planned(f, candidates = []) {
  const request = await f.service.request({ mode: 'automatic' })
  const body = { requestId: request.id, sessionId: request.agentSessionId }
  await f.service.claim(body)
  const evidence = await f.service.evidence(body)
  const factCards = evidence.sessions.map(session => ({ sessionId: session.sessionId, insight: 'Verified source result', refs: session.facts.map(fact => fact.ref.id) }))
  const coverage = factCards.flatMap(card => card.refs)
  const plan = { factCards, coverage, candidates: candidates.map(candidate => ({ ...candidate, refs: candidate.refs ?? coverage })) }
  await f.service.plan({ ...body, plan })
  return { body, plan, request }
}

test('primary source gate excludes open turns, synthetic messages, inherited/fork and generated sessions', () => {
  const log = events('one')
  log.splice(2, 0, { seq: 1.5, type: 'user/message', data: { source: { kind: 'dsh-superagent' } } })
  assert.equal(primaryEvidence({ sessionId: 's', events: log }).length, 2)
  assert.equal(primaryEvidence({ sessionId: 'worker-x', events: log }).length, 0)
  assert.equal(primaryEvidence({ sessionId: 'dream-abc', events: log }).length, 0)
  assert.equal(primaryEvidence({ sessionId: 's', events: log, inheritedEventCount: 4 }).length, 0)
  log.find(event => event.type === 'tool/call').data.name = 'subagent'
  assert.equal(primaryEvidence({ sessionId: 's', events: log }).length, 1)
})

test('both thresholds hold, and the cooldown anchors on the completion or the last attempt', () => {
  const state = { config: DREAM_DEFAULTS, consumed: [] }
  const refs = Array.from({ length: 10 }, (_, i) => ({ id: i, sessionId: `s${i % 5}` }))
  assert.equal(dreamGate(state, { refs }).eligible, true)
  assert.equal(dreamGate(state, { refs: refs.slice(0, 9) }).reason, 'insufficient_evidence')
  // A failed attempt starts the cooldown too: otherwise the next tick retries a run that already died.
  state.lastAttemptAt = new Date().toISOString()
  assert.equal(dreamGate(state, { refs }).reason, 'cooldown')
  state.lastCompletedAt = new Date().toISOString()
  assert.equal(dreamGate(state, { refs }).reason, 'cooldown')
  assert.equal(dreamGate(state, { refs }, Date.now() + 25 * 3600000).eligible, true)
})

test('config refuses fractional material thresholds and preserves committed settings after refusal', async t => {
  const f = await fixture(t)
  await assert.rejects(f.service.config({ minSessions: 1.5 }), /Invalid Dream setting/)
  await assert.rejects(f.service.config({ minPrimaryEvents: 1.5 }), /Invalid Dream setting/)
  assert.equal((await f.service.status()).config.minSessions, 5)
})

test('scan uses only registered source storage and deduplicates primary event identity', async t => {
  const f = await fixture(t)
  f.logs['session-duplicate'] = f.logs['session-0']
  f.logs['worker-evaluation'] = events('generated')
  const result = await scanDreamEvidence(f.ctx)
  assert.equal(result.refs.length, 10)
  assert.equal(result.refs.some(ref => ref.sessionId.startsWith('worker-')), false)
})

test('startup launches one refinement Session bound to the request and starts the cooldown', async t => {
  const f = await fixture(t)
  const request = await f.service.startup()
  assert.equal(request.status, 'running')
  assert.equal(f.launched.length, 1)
  assert.equal(f.launched[0].workspacePath, '/registered')
  assert.match(f.launched[0].title, /^自动精炼 \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  assert.match(f.launched[0].prompt, /dream_refine tool/)
  // The journal is the only binding: the caller never supplies the Session it was given.
  assert.equal(request.agentSessionId, 'dream-run-1')
  await f.service.startup()
  assert.equal(f.launched.length, 1)
  assert.equal((await f.service.status()).lastCompletedAt, undefined)
})

test('manual requests bypass counts but never the Session binding or the subject identity', async t => {
  const f = await fixture(t, { count: 1 })
  assert.equal((await f.service.startup()).reason, 'insufficient_sessions')
  await assert.rejects(f.service.request({ mode: 'manual' }), /current sessionId/)
  const request = await f.service.request({ sessionId: 'session-0' })
  assert.equal(request.snapshot.sessions.length, 1)
  assert.equal(request.agentSessionId, 'dream-run-1')
  await assert.rejects(f.service.claim({ requestId: request.id }), /requires a Session/)
  await assert.rejects(f.service.claim({ requestId: request.id, sessionId: 'dream-other' }), /No Dream request owns this call/)
  await assert.rejects(f.service.claim({ requestId: request.id, sessionId: request.agentSessionId, subjectId: 'subject_00000000-0000-4000-8000-000000000000' }), /subject mismatch/)
  assert.equal((await f.service.claim({ requestId: request.id, sessionId: request.agentSessionId })).run.phase, 'planning')
})

test('a second run cannot start while one is still expecting work', async t => {
  const f = await fixture(t)
  await f.service.startup()
  // Fresh evidence would pass the gate once the cooldown is over; the live run is what still holds it.
  f.logs['session-extra'] = events('extra')
  const second = await f.service.request({ mode: 'manual', crossSession: true })
  assert.equal(second.reason, 'in_progress')
  assert.equal(f.launched.length, 1)
})

test('a run that outlives its deadline is settled and its Session released', async t => {
  const f = await fixture(t)
  const request = await f.service.startup()
  await f.service.claim({ requestId: request.id, sessionId: request.agentSessionId })
  const state = await f.service.status()
  const deadline = Date.parse(state.runs[0].deadlineAt)
  assert.equal(deadline - Date.now() > DREAM_RUN_TIMEOUT_MS - 60000, true)
  // Pretend the clock moved past the deadline without waiting two hours.
  const later = createDreamService({ home: f.home, ctx: f.ctx, env: { DSH_SUBJECT_ID: subjectId }, now: () => deadline + 25 * 3600000,
    fetchImpl: async () => ({ ok: true, json: async () => ({ subjectId }) }),
    launch: async () => ({ sessionId: 'dream-run-2' }), abandon: async id => { f.abandoned.push(id) } })
  const { timedOut } = await later.maintain()
  assert.equal(timedOut.length, 1)
  assert.deepEqual(f.abandoned, [request.id])
  const settled = (await later.status()).runs[0]
  assert.equal(settled.phase, 'blocked')
  assert.match(settled.lastError, /deadline/)
  // Settling is idempotent, and a timed-out run no longer holds the gate.
  assert.equal((await later.maintain()).timedOut.length, 0)
  assert.equal((await later.request({ mode: 'manual', crossSession: true })).agentSessionId, 'dream-run-2')
})

test('a launch failure is journaled on the request instead of being retried silently', async t => {
  const f = await fixture(t), ctx = f.ctx
  const failing = createDreamService({ home: f.home, ctx, env: { DSH_SUBJECT_ID: subjectId },
    fetchImpl: async () => ({ ok: true, json: async () => ({ subjectId }) }),
    launch: async () => { throw new Error('preset missing') },
  })
  await assert.rejects(failing.request({ mode: 'automatic' }), /preset missing/)
  const [request] = (await failing.status()).requests
  assert.equal(request.status, 'failed')
  assert.match(request.lastError, /preset missing/)
  assert.equal(request.agentSessionId, null)
})

test('a scheduled check that throws is journaled with a consecutive count, and a passing check clears it', async t => {
  const f = await fixture(t)
  let failing = true
  // `scan` is what every automatic check runs, and it throws on every pass, which is what a broken check looks like.
  const service = createDreamService({ home: f.home, ctx: f.ctx, env: { DSH_SUBJECT_ID: subjectId },
    fetchImpl: async () => ({ ok: true, json: async () => ({ subjectId }) }),
    launch: async () => ({ sessionId: 'dream-run-1' }),
    scan: async () => { if (failing) throw new Error('registry unavailable'); return { sessions: [], refs: [] } },
  })
  await assert.rejects(service.checked(), /registry unavailable/)
  assert.match((await service.status()).lastMaintenanceError.message, /registry unavailable/)
  assert.equal((await service.status()).lastMaintenanceError.consecutive, 1)
  await assert.rejects(service.checked(), /registry unavailable/)
  assert.equal((await service.status()).lastMaintenanceError.consecutive, 2)

  failing = false
  await service.checked()
  assert.equal((await service.status()).lastMaintenanceError, undefined)
})

test('frozen evidence reads reject source mutation; newly appended events are deferred', async t => {
  const f = await fixture(t), request = await f.service.startup(), body = { requestId: request.id, sessionId: request.agentSessionId }
  await f.service.claim(body)
  f.logs['session-0'].push({ seq: 7, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  assert.equal((await f.service.evidence(body)).sessions[0].facts.length, 2)
  f.logs['session-0'][1].data.content = 'rewritten'
  await assert.rejects(f.service.evidence(body), /digest mismatch/)
})

test('analyzed no-op completion consumes covered facts and prevents terminal plan mutation', async t => {
  const f = await fixture(t), { body, plan } = await planned(f)
  const result = await f.service.execute(body)
  assert.equal(result.phase, 'completed')
  assert.equal((await f.service.status()).consumed.length, 10)
  await assert.rejects(f.service.plan({ ...body, plan }), /immutable/)
  assert.equal((await f.service.startup()).reason, 'cooldown')
})

test('owner staging holds candidate bodies; completion leaves the candidate for human review and never publishes', async t => {
  let staged = 0
  const calls = []
  const f = await fixture(t, { owner: async (name, path) => {
    calls.push(path)
    if (path === '/candidates') { staged++; return { candidateId: 'c1', bundleDigest: 'bundle', baselineDigest: null, entry: { content: 'SECRET-OWNER-BODY' } } }
    return {}
  } })
  const { body, plan } = await planned(f, [{ kind: 'skill', skillId: 'test-skill', expectedDigest: null, entry: { content: 'SECRET-OWNER-BODY' } }])
  const manifest = await readFile(join(f.home, 'evolution', 'dream', subjectId, 'manifest.json'), 'utf8')
  assert.equal(manifest.includes('SECRET-OWNER-BODY'), false)
  const result = await f.service.execute(body)
  // Nothing is validated or published on this path; the run only hands control to the panel.
  assert.equal(result.phase, 'completed')
  assert.equal(result.candidates[0].status, 'pending_review')
  assert.equal(calls.filter(path => path === '/validate' || path === '/publish').length, 0)
  assert.equal(staged, 1)
  const [a, b] = await Promise.all([f.service.execute(body), f.service.execute(body)])
  assert.equal(a.phase, 'completed'); assert.equal(b.phase, 'completed')
  assert.equal(staged, 1)
  await assert.rejects(f.service.authorize({ ...body, subjectId, scope: 'skill:stage', skillId: 'test-skill', entryDigest: hash(plan.candidates[0].entry) }), /settled|absent/)
})

test('staging binds the request id through the owner and sends the baseline as a POST body', async t => {
  const calls = []
  const f = await fixture(t, { owner: async (name, path, body) => {
    calls.push({ name, path, body })
    if (path === '/candidates') return { candidateId: 'c1', skillId: 'test-skill', bundleDigest: 'bundle', baselineDigest: null }
    if (path === '/baseline') return { revision: 2, digest: 'persona-digest' }
    return []
  } })
  const { request } = await planned(f, [{ kind: 'skill', skillId: 'test-skill', expectedDigest: null, entry: { content: 'instructions' } }])
  // The owner re-authorizes with the same request id, so it cannot stage into a different run.
  assert.equal(calls.find(call => call.path === '/candidates').body.requestId, request.id)
  const baseline = await f.service.baseline({ requestId: request.id, sessionId: request.agentSessionId })
  assert.deepEqual(baseline.persona, { revision: 2, digest: 'persona-digest' })
  // An empty object body keeps the Laputa call a POST; no body would be sent as GET.
  assert.deepEqual(calls.find(call => call.name === 'laputa' && call.path === '/baseline').body, {})
})

test('a skill publication recorded by the owner panel shows up on the run without touching the journal', async t => {
  const f = await fixture(t, { owner: async (name, path, body) => {
    if (path === '/candidates') return { candidateId: 'c1', skillId: 'test-skill', bundleDigest: 'bundle', baselineDigest: null }
    if (path === '/status' && body?.idempotencyKey === undefined) return []
    return {}
  } })
  const { body } = await planned(f, [{ kind: 'skill', skillId: 'test-skill', expectedDigest: null, entry: { content: 'instructions' } }])
  await f.service.execute(body)
  const before = await f.service.status()
  assert.equal(before.runs[0].candidates[0].status, 'pending_review')
  assert.equal(before.runs[0].candidates[0].publication, undefined)
  // The human approved it in the panel: the owner now reports it live.
  const live = await fixture(t, { owner: async (name, path) => path === '/status' ? [{ skillId: 'test-skill', bundleDigest: 'bundle', publicationId: 'pub1', version: 1, decisionDigest: 'd1' }] : { candidateId: 'c1', skillId: 'test-skill', bundleDigest: 'bundle', baselineDigest: null } })
  const published = await planned(live, [{ kind: 'skill', skillId: 'test-skill', expectedDigest: null, entry: { content: 'instructions' } }])
  await live.service.execute(published.body)
  const after = await live.service.status()
  assert.equal(after.runs[0].candidates[0].status, 'published')
  assert.deepEqual(after.runs[0].candidates[0].publication, { publicationId: 'pub1', version: 1, decisionDigest: 'd1' })
})

test('exact skill entry digest and staged owner candidate bind authorization; journal excludes arbitrary model fields', async t => {
  const f = await fixture(t, { owner: async () => ({ candidateId: 'c1', bundleDigest: 'bundle', entry: { content: 'OWNER-SECRET' } }) })
  const { body, plan } = await planned(f, [{ kind: 'skill', skillId: 'test-skill', expectedDigest: null, entry: { content: 'OWNER-SECRET' }, arbitrary: 'ARBITRARY-SECRET' }])
  const state = await f.service.status(), entryDigest = state.runs[0].plan.candidates[0].entryDigest
  const skillAuth = { ...body, scope: 'skill:stage', skillId: 'test-skill', entryDigest, expectedDigest: null, evidenceRefs: state.requests[0].snapshot.refs }
  assert.equal((await f.service.authorize(skillAuth)).authorized, true)
  await assert.rejects(f.service.authorize({ ...skillAuth, expectedDigest: 'f'.repeat(64) }), /Exact skill/)
  await assert.rejects(f.service.authorize({ ...skillAuth, evidenceRefs: [{ ...skillAuth.evidenceRefs[0], digest: 'forged' }, ...skillAuth.evidenceRefs.slice(1)] }), /provenance/)
  await assert.rejects(f.service.authorize({ ...skillAuth, evidenceRefs: skillAuth.evidenceRefs.map(ref => ({ ...ref, workspace: '/forged' })) }), /provenance/)
  await assert.rejects(f.service.authorize({ ...body, scope: 'skill:stage', skillId: 'test-skill', entryDigest: 'forged' }), /Exact skill/)
  await assert.rejects(f.service.authorize({ ...skillAuth, scope: 'skill:publish', candidateId: 'other', bundleDigest: 'bundle' }), /human in the owner panel/)
  const manifest = await readFile(join(f.home, 'evolution', 'dream', subjectId, 'manifest.json'), 'utf8')
  assert.equal(manifest.includes('OWNER-SECRET'), false); assert.equal(manifest.includes('ARBITRARY-SECRET'), false)
  assert.ok(plan.candidates.length)
})

test('persona and skill candidates both settle into review without any owner publication call', async t => {
  const f = await fixture(t, { owner: async (name, path) => path.includes('candidates') ? { candidateId: `${name}-candidate`, bundleDigest: 'bundle', baselineDigest: null } : [] })
  const request = await f.service.startup(), body = { requestId: request.id, sessionId: request.agentSessionId }
  await f.service.claim(body); const evidence = await f.service.evidence(body)
  const refs = evidence.sessions.flatMap(s => s.facts.map(fact => fact.ref.id))
  await f.service.plan({ ...body, plan: { factCards: evidence.sessions.map(s => ({ sessionId: s.sessionId, refs: s.facts.map(f => f.ref.id) })), coverage: refs, candidates: [
    { kind: 'persona', summary: 'Source-grounded insight', files: { 'SOUL.md': 'insight' }, expectedBaseRevision: 0, expectedDraftDigest: 'digest', refs: refs.slice(0, 2) },
    { kind: 'skill', skillId: 'skill', entry: { content: 'instructions' }, expectedDigest: null, refs: refs.slice(2) },
  ] } })
  const personaAuth = { ...body, subjectId, scope: 'persona:stage', filesDigest: hash({ 'SOUL.md': 'insight' }), expectedBaseRevision: 0, expectedDraftDigest: 'digest', summary: 'Source-grounded insight', evidenceIds: refs.slice(0, 2) }
  assert.equal((await f.service.authorize(personaAuth)).authorized, true)
  await assert.rejects(f.service.authorize({ ...personaAuth, expectedDraftDigest: 'other' }), /Exact persona/)
  const result = await f.service.execute(body)
  assert.equal(result.phase, 'completed')
  assert.deepEqual(result.candidates.map(candidate => candidate.status), ['pending_review', 'pending_review'])
  const status = await f.service.status()
  assert.equal(status.consumed.length, refs.length)
  assert.ok(status.lastCompletedAt)
})

test('a plan that cites an unknown ref names the card, the ref and the id shape', async t => {
  const f = await fixture(t), request = await f.service.startup(), body = { requestId: request.id, sessionId: request.agentSessionId }
  await f.service.claim(body)
  const evidence = await f.service.evidence(body), card = evidence.sessions[0]
  await assert.rejects(f.service.plan({ ...body, plan: { factCards: [{ sessionId: card.sessionId, refs: ['event:deadbeef'] }], coverage: ['event:deadbeef'], candidates: [] } }),
    /Fact card #0 cites "event:deadbeef": not a frozen ref id.*64 hex/)
})

test('a card that cites another session ref is refused with both sessions named', async t => {
  const f = await fixture(t), request = await f.service.startup(), body = { requestId: request.id, sessionId: request.agentSessionId }
  await f.service.claim(body)
  const [first, second] = (await f.service.evidence(body)).sessions
  const foreign = second.facts[0].ref.id
  await assert.rejects(f.service.plan({ ...body, plan: { factCards: [{ sessionId: first.sessionId, refs: [foreign] }], coverage: [foreign], candidates: [] } }),
    new RegExp(`belongs to ${second.sessionId}, not ${first.sessionId}`))
})

test('a candidate without refs is refused by index and told what to cite', async t => {
  const f = await fixture(t), request = await f.service.startup(), body = { requestId: request.id, sessionId: request.agentSessionId }
  await f.service.claim(body)
  const evidence = await f.service.evidence(body)
  const factCards = evidence.sessions.map(source => ({ sessionId: source.sessionId, refs: source.facts.map(fact => fact.ref.id) }))
  const coverage = factCards.flatMap(card => card.refs)
  await assert.rejects(f.service.plan({ ...body, plan: { factCards, coverage, candidates: [{ kind: 'skill', skillId: 'test-skill', expectedDigest: null, entry: { content: 'instructions' } }] } }),
    /Candidate #0 \(skill:test-skill\) has no refs array.*covered ids/)
})

test('a ref written as event:<seq>:<digest> is repaired to the frozen id and counted', async t => {
  const f = await fixture(t), request = await f.service.startup(), body = { requestId: request.id, sessionId: request.agentSessionId }
  await f.service.claim(body)
  const evidence = await f.service.evidence(body)
  const target = evidence.sessions[0].facts[0].ref, malformed = `event:${target.seq}:${target.digest}`
  const factCards = evidence.sessions.map(source => ({ sessionId: source.sessionId, refs: source.facts.map(fact => fact.ref.id === target.id ? malformed : fact.ref.id) }))
  const coverage = factCards.flatMap(card => card.refs).map(id => id === malformed ? target.id : id)
  const run = await f.service.plan({ ...body, plan: { factCards, coverage, candidates: [] } })
  // The sequence number is a listing artifact: the digest alone is the identity.
  assert.equal(run.planRepairs, 1)
  assert.deepEqual(run.plan.factCards.flatMap(card => card.refs).filter(id => id === malformed), [])
  assert.equal(run.plan.coverage.includes(target.id), true)
})

test('an empty plan settles the run without execute and frees the gate', async t => {
  const f = await fixture(t), { body } = await planned(f)
  const settled = (await f.service.status()).runs[0]
  assert.equal(settled.phase, 'completed')
  assert.ok(settled.completedAt)
  assert.equal((await f.service.status()).consumed.length, 10)
  // execute stays idempotent for a settled run instead of staging anything.
  assert.equal((await f.service.execute(body)).phase, 'completed')
  await assert.rejects(f.service.plan({ ...body, plan: { factCards: [{ sessionId: 'session-0', refs: ['event:x'] }], coverage: ['event:x'], candidates: [] } }), /immutable/)
  assert.equal((await f.service.startup()).reason, 'cooldown')
})

test('a request whose run already finished is recorded as completed, not timed out', async t => {
  const f = await fixture(t, { owner: async (name, path) => path === '/candidates' ? { candidateId: 'c1', skillId: 'test-skill', bundleDigest: 'bundle', baselineDigest: null } : {} })
  const { body } = await planned(f, [{ kind: 'skill', skillId: 'test-skill', expectedDigest: null, entry: { content: 'instructions' } }])
  await f.service.execute(body)
  const deadline = Date.parse((await f.service.status()).requests[0].deadlineAt)
  const later = createDreamService({ home: f.home, ctx: f.ctx, env: { DSH_SUBJECT_ID: subjectId }, now: () => deadline + 3600000,
    fetchImpl: async () => ({ ok: true, json: async () => ({ subjectId }) }), owner: async () => [],
    launch: async () => ({ sessionId: 'dream-run-2' }), abandon: async id => { f.abandoned.push(id) } })
  assert.deepEqual((await later.maintain()).timedOut, [])
  const settled = await later.status()
  assert.equal(settled.requests[0].status, 'completed')
  assert.equal(settled.requests[0].lastError, undefined)
  assert.deepEqual(f.abandoned, [])
})

test('manifest serializes concurrent writes and survives reopening', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dream-journal-')); t.after(() => rm(home, { recursive: true, force: true }))
  const a = new DreamJournal(home, subjectId), b = new DreamJournal(home, subjectId)
  await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? a : b).update(state => { state.count = (state.count ?? 0) + 1; return null })))
  assert.equal((await new DreamJournal(home, subjectId).read()).count, 8)
})

test('the schedule runs one checked pass per real persistence identity', async t => {
  let callback, checks = 0, cleanup
  const persistence = { identity: Symbol() }, appReady = { onReady: fn => { callback = fn; return () => {} } }
  const ctx = { get: name => name === 'appReady' ? appReady : name === 'sessionPersistence' ? persistence : undefined,
    effect: dispose => { cleanup = dispose() } }
  // One tick must settle stale runs and check eligibility together, so a failed check is journaled once by the service.
  const dream = { checked: async () => { checks++ } }
  startDreamSchedule(ctx, dream)
  assert.equal(checks, 0)
  callback()
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
  assert.equal(checks, 1)
  // A plugin reload on the same runtime must not arm a second timer.
  startDreamSchedule(ctx, dream); callback()
  await Promise.resolve(); await Promise.resolve()
  assert.equal(checks, 1)
  cleanup?.()
})
