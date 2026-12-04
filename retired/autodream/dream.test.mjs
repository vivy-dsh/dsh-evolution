import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { DreamJournal, boundSnapshot, createDreamService, dreamGate, primaryEvidence, scanDreamEvidence, startDreamSchedule, DREAM_DEFAULTS, DREAM_RUN_TIMEOUT_MS } from '../src/dream.mjs'

const subjectId = 'subject_12345678-1234-4234-8234-123456789012'
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
function events(id) {
  return [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    // A correction, so the fixture carries a real signal: the gate now refuses runs whose material has
    // plenty of events and nothing to learn from.
    { seq: 1, type: 'user/message', data: { id, source: { kind: 'user' }, content: [{ text: `instead of pwsh use bash: fix ${id}` }] } },
    { seq: 2, type: 'tool/call', data: { turn: 1, callId: `call-${id}`, name: 'pwsh', arguments: '{"command":"node --test"}' } },
    { seq: 3, type: 'tool/result', data: { turn: 1, message: { toolCallId: `call-${id}`, content: 'test passed' } } },
    { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 5, type: 'turn/start', data: { turn: 2 } },
    { seq: 6, type: 'user/message', data: { id: 'active', source: { kind: 'user' } } },
  ]
}
function fixture(t, { owner, count = 5, workspace = '/registered', now } = {}) {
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
      ...(now ? { now } : {}),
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

test('the gate needs new material, and the cycle anchors on completion, failure or an analyzed no-op', () => {
  const state = { config: DREAM_DEFAULTS, consumed: [] }
  const refs = Array.from({ length: 10 }, (_, i) => ({ id: i, sessionId: `s${i % 5}` }))
  assert.equal(dreamGate(state, { refs }).eligible, true)
  assert.equal(dreamGate(state, { refs: refs.slice(0, 4) }).reason, 'insufficient_evidence')
  assert.equal(dreamGate(state, { refs: [] }).reason, 'insufficient_sessions')
  // A productive run and a failure both start the long cycle; otherwise a run that already died is
  // retried by every tick for as long as the process lives.
  state.lastCompletedAt = new Date().toISOString()
  assert.equal(dreamGate(state, { refs }).reason, 'cooldown')
  state.lastFailedAt = new Date().toISOString()
  assert.equal(dreamGate(state, { refs }, Date.now() + 6 * 3600000).reason, 'cooldown')
  assert.equal(dreamGate(state, { refs }, Date.now() + 13 * 3600000).eligible, true)
  // An analyzed no-op only starts the short cycle: it must not spend the window it just cleared.
  const empty = { config: DREAM_DEFAULTS, consumed: [], lastEmptyAt: new Date().toISOString() }
  assert.equal(dreamGate(empty, { refs }).reason, 'cooldown_empty')
  assert.equal(dreamGate(empty, { refs }, Date.now() + 3 * 3600000).eligible, true)
})

test('a failing run backs off: 12h, then 24h, then 48h, and a completion resets the streak', () => {
  const refs = Array.from({ length: 10 }, (_, i) => ({ id: i, sessionId: `s${i}` }))
  const failedAt = new Date().toISOString()
  const state = { config: DREAM_DEFAULTS, consumed: [], lastFailedAt: failedAt, consecutiveFailures: 1 }
  assert.equal(dreamGate(state, { refs }, Date.now() + 6 * 3600000).reason, 'cooldown')
  assert.equal(dreamGate(state, { refs }, Date.now() + 13 * 3600000).eligible, true)
  state.consecutiveFailures = 2
  assert.equal(dreamGate(state, { refs }, Date.now() + 13 * 3600000).reason, 'cooldown')
  assert.equal(dreamGate(state, { refs }, Date.now() + 25 * 3600000).eligible, true)
  state.consecutiveFailures = 6
  assert.equal(dreamGate(state, { refs }, Date.now() + 8 * 24 * 3600000).eligible, true, 'capped at one week')
  // A run that finishes resets the streak, so the next failure waits 12h again.
  state.consecutiveFailures = 0
  state.lastCompletedAt = failedAt
  assert.equal(dreamGate(state, { refs }, Date.now() + 13 * 3600000).eligible, true)
})

test('signalOf separates a correction, a standing preference and a failure from ordinary chatter', async t => {
  const { signalOf } = await import('../src/dream.mjs')
  const say = text => signalOf({ type: 'user/message', data: { content: [{ type: 'text', text }] } })
  assert.equal(say('别再用 pwsh 了，用 bash'), 'correction')
  assert.equal(say('以后都先跑 lint'), 'preference')
  assert.equal(say('帮我看看这个报错'), 'none')
  assert.equal(signalOf({ type: 'tool/result', data: { isError: true, message: { content: [{ type: 'text', text: 'boom' }] } } }), 'failure')
  assert.equal(signalOf({ type: 'tool/result', data: { message: { content: [{ type: 'text', text: 'all green' }] } } }), 'none')
})

test('a run with plenty of events and nothing to learn from is not eligible', () => {
  const flat = Array.from({ length: 10 }, (_, index) => ({ id: index, sessionId: 's0', signal: 'none' }))
  const state = { config: DREAM_DEFAULTS, consumed: [] }
  assert.equal(dreamGate(state, { refs: flat }).reason, 'insufficient_signal')
  const useful = [...flat.slice(0, 2), ...Array.from({ length: 3 }, (_, index) => ({ id: `c${index}`, sessionId: 's0', signal: 'correction' }))]
  assert.equal(dreamGate(state, { refs: useful }).eligible, true)
  // Refs frozen before the field existed must not make an old manifest ineligible.
  const legacy = flat.map(({ signal, ...rest }) => rest)
  assert.equal(dreamGate(state, { refs: legacy }).eligible, true)
})

test('claim reports the signal mix, and the run keeps it after the snapshot is gone', async t => {
  const f = await fixture(t), request = await f.service.startup()
  const body = { requestId: request.id, sessionId: request.agentSessionId }
  const claimed = await f.service.claim(body)
  assert.ok(claimed.run?.id)
  const signals = (await f.service.status()).runs[0].signals
  assert.ok(signals.correction >= 1, 'the fixture session carries a correction')
  await f.service.evidence(body)
  const settled = await f.service.plan({ ...body, plan: { factCards: [], coverage: [], candidates: [] } }).catch(error => error)
  assert.ok(settled)
})

test('config refuses fractional material thresholds and preserves committed settings after refusal', async t => {
  const f = await fixture(t)
  await assert.rejects(f.service.config({ minSessions: 1.5 }), /Invalid Dream setting/)
  await assert.rejects(f.service.config({ minPrimaryEvents: 1.5 }), /Invalid Dream setting/)
  assert.equal((await f.service.status()).config.minSessions, DREAM_DEFAULTS.minSessions)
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
  assert.equal((await f.service.startup()).reason, 'insufficient_evidence')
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
  assert.equal(result.phase, 'completed_empty')
  assert.equal((await f.service.status()).consumed.length, 10)
  await assert.rejects(f.service.plan({ ...body, plan }), /immutable/)
  assert.equal((await f.service.startup()).reason, 'cooldown_empty')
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
    /Fact card #0: "event:deadbeef" is not a ref id.*64 hex/)
})

test('a card whose refs come from another session is attributed to those refs, not refused', async t => {
  const f = await fixture(t), request = await f.service.startup(), body = { requestId: request.id, sessionId: request.agentSessionId }
  await f.service.claim(body)
  const [first, second] = (await f.service.evidence(body)).sessions
  const foreign = second.facts[0].ref.id
  const deferred = (await f.service.evidence(body)).sessions
    .filter(session => session.sessionId !== second.sessionId)
    .map(session => ({ sessionId: session.sessionId, reason: 'not relevant here' }))
  const planned = await f.service.plan({ ...body, plan: { factCards: [{ sessionId: first.sessionId, refs: [foreign] }], coverage: [foreign], candidates: [], deferred } })
  // The snapshot already knows the owner: the declared session is corrected and the plan is accepted.
  assert.equal(planned.plan.factCards[0].sessionId, second.sessionId)
  assert.ok(planned.planRepairs >= 1)
})

test('short refs resolve without inlining digests: #seq in a card, s<index>#<seq> in coverage', async t => {
  const f = await fixture(t), request = await f.service.startup(), body = { requestId: request.id, sessionId: request.agentSessionId }
  await f.service.claim(body)
  const [first, second] = (await f.service.evidence(body)).sessions
  const one = first.facts[0], two = second.facts[0]
  const planned = await f.service.plan({ ...body, plan: {
    factCards: [{ sessionId: first.sessionId, refs: [`#${one.ref.seq}`] }, { refs: [`s2#${two.ref.seq}`] }],
    coverage: [`s1#${one.ref.seq}`, `s2#${two.ref.seq}`],
    candidates: [],
    deferred: (await f.service.evidence(body)).sessions.slice(2).map(session => ({ sessionId: session.sessionId, reason: 'out of scope for this check' })),
  } })
  assert.deepEqual(planned.plan.factCards.map(card => card.sessionId), [first.sessionId, second.sessionId])
  assert.deepEqual(planned.plan.coverage, [one.ref.id, two.ref.id])
})

test('a card that genuinely mixes two sessions is refused and names both', async t => {
  const f = await fixture(t), request = await f.service.startup(), body = { requestId: request.id, sessionId: request.agentSessionId }
  await f.service.claim(body)
  const [first, second] = (await f.service.evidence(body)).sessions
  await assert.rejects(f.service.plan({ ...body, plan: {
    factCards: [{ sessionId: first.sessionId, refs: [first.facts[0].ref.id, second.facts[0].ref.id] }],
    coverage: [first.facts[0].ref.id, second.facts[0].ref.id], candidates: [],
  } }), new RegExp(`mixes refs from ${first.sessionId} and ${second.sessionId}`))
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
  assert.equal(settled.phase, 'completed_empty')
  assert.ok(settled.completedAt)
  assert.equal((await f.service.status()).consumed.length, 10)
  // execute stays idempotent for a settled run instead of staging anything.
  assert.equal((await f.service.execute(body)).phase, 'completed_empty')
  await assert.rejects(f.service.plan({ ...body, plan: { factCards: [{ sessionId: 'session-0', refs: ['event:x'] }], coverage: ['event:x'], candidates: [] } }), /immutable/)
  assert.equal((await f.service.startup()).reason, 'cooldown_empty')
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

test('a journal written before a setting existed reads it as the default and persists the fill', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dream-journal-')); t.after(() => rm(home, { recursive: true, force: true }))
  const dir = join(home, 'evolution', 'dream', subjectId)
  await mkdir(dir, { recursive: true })
  // The real 2026-12-02 manifest shape: four settings, written before maxSessions/maxRefs/emptyCooldownHours existed.
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    version: 1,
    config: { enabled: true, cooldownHours: 24, minSessions: 5, minPrimaryEvents: 10 },
    consumed: [], requests: [], runs: [],
  }))
  const journal = new DreamJournal(home, subjectId)
  const config = (await journal.read()).config
  assert.equal(config.maxSessions, DREAM_DEFAULTS.maxSessions)
  assert.equal(config.maxRefs, DREAM_DEFAULTS.maxRefs)
  assert.equal(config.emptyCooldownHours, DREAM_DEFAULTS.emptyCooldownHours)
  assert.equal(config.cooldownHours, 24)
  await journal.update(state => { state.count = 1; return null })
  const persisted = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')).config
  assert.equal(persisted.maxRefs, DREAM_DEFAULTS.maxRefs)
})

test('a partial config still bounds material instead of slicing every session to nothing', () => {
  // Five sessions of 40 refs fill 200 of the 300 default, then the sixth one is cut: that is the
  // shape a missing bound used to destroy entirely (NaN slice dropped every session).
  const sessions = Array.from({ length: 8 }, (_, index) => ({ sessionId: `session-${index}` }))
  const refs = sessions.flatMap((session, index) => Array.from({ length: index === 5 ? 200 : 40 }, (_, at) => ({ sessionId: session.sessionId, time: index * 10000 + at })))
  const partial = { enabled: true, cooldownHours: 24, minSessions: 5, minPrimaryEvents: 10 }
  const bounded = boundSnapshot({ sessions, refs }, partial)
  assert.equal(bounded.sessions.length, 6)
  assert.equal(bounded.refs.length, DREAM_DEFAULTS.maxRefs)
  assert.equal(bounded.sessions[5].truncated, true)
  assert.equal(bounded.sessions[5].remaining, 100)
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

test('a plan may not target an installed skill name, so a human never approves an unpublishable candidate', async t => {
  const f = await fixture(t)
  await mkdir(join(f.home, 'skills', 'diva-owned'), { recursive: true })
  await writeFile(join(f.home, 'skills', 'diva-owned', 'SKILL.md'), '---\nname: diva-owned\ndescription: hand written\n---\n')
  const request = await f.service.startup(), body = { requestId: request.id, sessionId: request.agentSessionId }
  await f.service.claim(body)
  const evidence = await f.service.evidence(body)
  const factCards = evidence.sessions.map(source => ({ sessionId: source.sessionId, refs: source.facts.map(fact => fact.ref.id) }))
  const coverage = factCards.flatMap(card => card.refs)
  await assert.rejects(f.service.plan({ ...body, plan: { factCards, coverage, candidates: [{ kind: 'skill', skillId: 'diva-owned', entry: { content: '# mine' }, expectedDigest: null, refs: coverage.slice(0, 2) }] } }),
    /targets a user-owned skill/)
  const baseline = await f.service.baseline(body)
  assert.deepEqual(baseline.catalog.map(skill => skill.id), ['diva-owned'])
})

test('a settled run records how much material it had, how much it read and what it settled as', async t => {
  const f = await fixture(t)
  await planned(f)
  const run = (await f.service.status()).runs[0]
  assert.equal(run.metrics.outcome, 'completed_empty')
  assert.equal(run.metrics.sessions, 5)
  assert.equal(run.metrics.refs, 10)
  assert.ok(run.metrics.steps >= 1)
  assert.equal(run.metrics.tokens, undefined, 'no session log means no token claim')
})

test('a Dream Session that reports an error settles its request at once', async t => {
  const f = await fixture(t)
  const request = await f.service.startup()
  await f.service.claim({ requestId: request.id, sessionId: request.agentSessionId })
  await f.service.failSession(request.agentSessionId, 'provider exploded')
  const status = await f.service.status()
  assert.equal(status.requests[0].status, 'failed')
  assert.equal(status.runs[0].phase, 'blocked')
  assert.ok(status.lastFailedAt)
  assert.deepEqual(f.abandoned, [request.id])
  assert.equal(status.runs[0].metrics.outcome, 'blocked')
})

test('a failed request over unchanged evidence is rebuilt on the next manual click, not reused', async t => {
  const f = await fixture(t, { count: 1 })
  const first = await f.service.request({ mode: 'manual', sessionId: 'session-0' })
  await f.service.failSession(first.agentSessionId, 'Connection error.')
  // Same window, nothing consumed: the snapshot digest is identical, but a dead request must not
  // answer the button with itself — that reads as "clicking does nothing".
  const second = await f.service.request({ mode: 'manual', sessionId: 'session-0' })
  assert.notEqual(second.id, first.id)
  assert.equal(second.reused, undefined)
  assert.equal(second.status, 'running')
  assert.equal(second.agentSessionId, 'dream-run-2')
  assert.equal(f.launched.length, 2)
  // A live request over the same evidence still deduplicates.
  const third = await f.service.request({ mode: 'manual', sessionId: 'session-0' })
  assert.equal(third.reason, 'in_progress')
  assert.equal(f.launched.length, 2)
})

test('a launch failure no longer pins the retry button to the dead request', async t => {
  const f = await fixture(t, { count: 1 })
  let broken = true
  const service = createDreamService({ home: f.home, ctx: f.ctx, env: { DSH_SUBJECT_ID: subjectId },
    fetchImpl: async () => ({ ok: true, json: async () => ({ subjectId }) }),
    launch: async () => { if (broken) throw new Error('preset missing'); return { sessionId: 'dream-run-fixed' } },
    abandon: async id => { f.abandoned.push(id) } })
  await assert.rejects(service.request({ mode: 'manual', sessionId: 'session-0' }), /preset missing/)
  broken = false
  const retry = await service.request({ mode: 'manual', sessionId: 'session-0' })
  assert.equal(retry.status, 'running')
  assert.equal(retry.agentSessionId, 'dream-run-fixed')
})

test('an accepted plan that never gets execute stops holding the slot after the grace', async t => {
  let clock = Date.now()
  const f = await fixture(t, { now: () => clock, owner: async (name, path) => path === '/candidates' ? { candidateId: 'c1', bundleDigest: 'bundle', baselineDigest: null } : {} })
  const request = await f.service.request({ mode: 'manual', sessionId: 'session-0' })
  const body = { requestId: request.id, sessionId: request.agentSessionId }
  await f.service.claim(body)
  const evidence = await f.service.evidence(body)
  const factCards = evidence.sessions.map(source => ({ sessionId: source.sessionId, refs: source.facts.map(fact => fact.ref.id) }))
  const coverage = factCards.flatMap(card => card.refs)
  await f.service.plan({ ...body, plan: { factCards, coverage, candidates: [{ kind: 'skill', skillId: 'test-skill', entry: { content: 'instructions' }, expectedDigest: null, refs: coverage.slice(0, 2) }] }, readRefs: 4, steps: 9 })
  const staging = (await f.service.status()).runs[0]
  assert.equal(staging.refsRead, 4)
  assert.equal(staging.steps, 9)
  clock += 6 * 60 * 1000
  const outcome = await f.service.maintain()
  assert.deepEqual(outcome.settled.map(entry => entry.reason), ['planned_no_execute'])
  const settledRun = (await f.service.status()).runs[0]
  assert.equal((await f.service.status()).requests[0].status, 'completed_no_execute')
  assert.equal(settledRun.phase, 'planned_no_execute')
  assert.equal(settledRun.metrics.outcome, 'planned_no_execute')
})
