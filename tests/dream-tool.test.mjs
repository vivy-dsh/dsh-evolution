import test from 'node:test'
import assert from 'node:assert/strict'
import { dreamToolDefinition } from '../src/dream-tool.mjs'

const at = Date.parse('2026-11-10T01:00:00.000Z')
/** A call's routing fields, without the per-call `steps` counter the tool attaches to every request. */
const call = ([name, body]) => [name, Object.fromEntries(Object.entries(body ?? {}).filter(([key]) => key !== 'steps'))]

function material() {
  return {
    requestId: 'dream_1',
    snapshotDigest: 'a'.repeat(64),
    sessions: [
      { sessionId: 'session-a', upperBound: 3, facts: [
        { ref: { id: 'event:1', sessionId: 'session-a', seq: 1 }, event: { time: at, type: 'user/message', data: { content: [{ text: 'fix the failing build' }] } } },
        { ref: { id: 'event:2', sessionId: 'session-a', seq: 2 }, event: { time: at + 1, type: 'tool/call', data: { name: 'pwsh', arguments: '{"command":"npm test"}' } } },
        { ref: { id: 'event:3', sessionId: 'session-a', seq: 3 }, event: { time: at + 2, type: 'tool/result', data: { message: { content: [{ type: 'text', text: 'all green' }] } } } },
      ] },
      { sessionId: 'session-b', upperBound: 1, facts: [
        { ref: { id: 'event:4', sessionId: 'session-b', seq: 0 }, event: { time: at + 3, type: 'user/message', data: { content: [{ text: 'ship it' }] } } },
      ] },
    ],
  }
}

function fixture() {
  const calls = []
  const dream = {
    claim: async body => { calls.push(['claim', body]); return { run: { id: 'run_1', phase: 'planning', candidates: [] }, request: { id: 'dream_1', mode: 'manual', snapshotDigest: 'a'.repeat(64), snapshot: { sessions: [{ sessionId: 'session-a', upperBound: 3 }, { sessionId: 'session-b', upperBound: 1 }], refs: [1, 2, 3, 4] } } } },
    evidence: async body => { calls.push(['evidence', body]); return material() },
    baseline: async body => { calls.push(['baseline', body]); return { persona: { revision: 3, digest: 'b'.repeat(64), draftDigest: 'd'.repeat(64) }, skills: { skills: [{ skillId: 'diva-dream', bundleDigest: 'c'.repeat(64), provider: 'skill' }] } } },
    plan: async body => { calls.push(['plan', body]); return { id: 'run_1', phase: 'planned', plan: { factCards: [1], coverage: [1, 2], candidates: [{ kind: 'persona' }] }, candidates: [{ kind: 'persona', status: 'staged' }] } },
    execute: async body => { calls.push(['execute', body]); return { id: 'run_1', phase: 'completed', candidates: [{ kind: 'persona', status: 'pending_review' }] } },
    // `status()` returns the whole journal; the tool picks the one run the calling Session owns.
    status: async () => ({
      requests: [{ id: 'dream_1', agentSessionId: 'dream-one' }, { id: 'dream_2', agentSessionId: 'dream-two' }],
      runs: [{ id: 'run_1', requestId: 'dream_1', phase: 'planned', candidates: [] }, { id: 'run_2', requestId: 'dream_2', phase: 'completed', candidates: [] }],
    }),
  }
  return { dream, calls, tool: dreamToolDefinition(dream) }
}

const session = id => ({ agent: { id } })

test('dream_refine refuses a call with no Session identity at all', async () => {
  const { tool } = fixture()
  await assert.rejects(tool.execute({ command: 'claim' }, undefined), /Dream refinement Session/)
  await assert.rejects(tool.execute({ command: 'claim' }, { agent: {} }), /Dream refinement Session/)
})

test('dream_refine binds every command to the calling Session and keeps the claim result small', async () => {
  const { tool, calls } = fixture()
  const claimed = await tool.execute({ command: 'claim' }, session('dream-one'))
  assert.deepEqual(call(calls[0]), ['claim', { sessionId: 'dream-one' }])
  assert.equal(claimed.request, 'dream_1')
  assert.equal(claimed.refs, 4)
  assert.deepEqual(claimed.sessions.map(source => source.sessionId), ['session-a', 'session-b'])
  assert.equal(JSON.stringify(claimed).includes('snapshot":'), false)
})

test('dream_refine pages evidence by session and reads one ref in full', async () => {
  const { tool, calls } = fixture()
  await assert.rejects(tool.execute({ command: 'evidence' }, session('dream-one')), /Call claim first/)
  const claimed = await tool.execute({ command: 'claim' }, session('dream-one'))
  assert.equal(claimed.request, 'dream_1')
  assert.deepEqual(call(calls.at(-1)), ['claim', { sessionId: 'dream-one' }])
  const list = await tool.execute({ command: 'evidence' }, session('dream-one'))
  assert.deepEqual(call(calls.at(-1)), ['evidence', { sessionId: 'dream-one', requestId: 'dream_1' }])
  assert.deepEqual(list.sessions.map(source => [source.sessionId, source.refs]), [['session-a', 3], ['session-b', 1]])
  const page = await tool.execute({ command: 'evidence', session: 'session-a', limit: 2 }, session('dream-one'))
  assert.equal(page.refs.length, 2)
  assert.equal(page.next.offset, 2)
  assert.match(page.refs[0], /event:1 .*user\/message :: fix the failing build/)
  assert.match(page.refs[1], /pwsh\(\{"command":"npm test"\}\)/)
  const rest = await tool.execute({ command: 'evidence', session: 'session-a', offset: 2 }, session('dream-one'))
  assert.equal(rest.refs.length, 1)
  assert.equal(rest.next, null)
  const detail = await tool.execute({ command: 'evidence', ref: 'event:3' }, session('dream-one'))
  assert.equal(detail.type, 'tool/result')
  assert.equal(detail.text, 'all green')
  await assert.rejects(tool.execute({ command: 'evidence', session: 'nope' }, session('dream-one')), /Unknown session/)
  await assert.rejects(tool.execute({ command: 'evidence', ref: 'event:zzz' }, session('dream-one')), /Unknown ref/)
})

test('dream_refine reads the baseline, submits a plan and stages nothing on its own', async () => {
  const { tool, calls } = fixture()
  await tool.execute({ command: 'claim' }, session('dream-one'))
  const baseline = await tool.execute({ command: 'baseline' }, session('dream-one'))
  assert.equal(baseline.persona.revision, 3)
  assert.equal(baseline.persona.draftDigest, 'd'.repeat(64))
  assert.deepEqual(baseline.skills, [{ id: 'diva-dream', digest: 'c'.repeat(64), provider: 'skill' }])
  await assert.rejects(tool.execute({ command: 'plan' }, session('dream-one')), /plan object/)
  const plan = { coverage: ['event:1'], candidates: [], factCards: [] }
  const planned = await tool.execute({ command: 'plan', plan }, session('dream-one'))
  assert.equal(calls.at(-1)[1].plan, plan)
  assert.deepEqual(planned.candidates, [{ kind: 'persona', status: 'staged' }])
  const executed = await tool.execute({ command: 'execute' }, session('dream-one'))
  assert.equal(executed.phase, 'completed')
  assert.deepEqual(executed.candidates, [{ kind: 'persona', status: 'pending_review' }])
  assert.match(executed.note, /human decision/)
})

test('dream_refine status reports only the calling Session run and refuses unknown commands', async () => {
  const { tool } = fixture()
  await tool.execute({ command: 'claim' }, session('dream-one'))
  const status = await tool.execute({ command: 'status' }, session('dream-one'))
  assert.equal(status.runId, 'run_1')
  // Another Session sees its own run, never the caller's.
  const other = await tool.execute({ command: 'status', request: 'dream_2' }, session('dream-two'))
  assert.equal(other.runId, 'run_2')
  await assert.rejects(tool.execute({ command: 'publish' }, session('dream-one')), /Unknown command/)
})

test('evidence lines keep the sequence out of the ref id and explain the id shape', async () => {
  const { tool } = fixture()
  await tool.execute({ command: 'claim' }, session('dream-one'))
  const page = await tool.execute({ command: 'evidence', session: 'session-a', limit: 2 }, session('dream-one'))
  assert.match(page.refs[0], /^seq=1 event:1 t=.*user\/message :: fix the failing build$/)
  assert.match(page.note, /64 hex/)
  const rest = await tool.execute({ command: 'evidence', session: 'session-a', offset: 2 }, session('dream-one'))
  assert.equal(rest.note, undefined)
})

test('the plan response says whether execute is still required', async () => {
  const staged = fixture()
  await staged.tool.execute({ command: 'claim' }, session('dream-one'))
  const planned = await staged.tool.execute({ command: 'plan', plan: { coverage: ['event:1'], candidates: [{ kind: 'persona' }], factCards: [] } }, session('dream-one'))
  assert.match(planned.next, /Call execute/)
  const empty = fixture()
  empty.dream.plan = async () => ({ id: 'run_1', phase: 'completed', plan: { factCards: [], coverage: ['event:1'], candidates: [] }, candidates: [] })
  await empty.tool.execute({ command: 'claim' }, session('dream-one'))
  const settled = await empty.tool.execute({ command: 'plan', plan: { coverage: ['event:1'], candidates: [], factCards: [] } }, session('dream-one'))
  assert.match(settled.next, /settled/)
})

test('repeated commands stay bound to the Session and reuse the cached material', async () => {
  const { tool, calls } = fixture()
  await tool.execute({ command: 'claim' }, session('dream-one'))
  await tool.execute({ command: 'claim' }, session('dream-one'))
  // The second call carries the binding the first one established, without a request argument.
  assert.deepEqual(calls.map(entry => call(entry)[1]), [{ sessionId: 'dream-one' }, { sessionId: 'dream-one', requestId: 'dream_1' }])
  const bounded = await tool.execute({ command: 'evidence' }, session('dream-one'))
  assert.ok(bounded.sessions.length)
})
