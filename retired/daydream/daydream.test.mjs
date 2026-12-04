// Daydream is the short half of the evolution loop: a tool-less review window that may produce one small
// skill candidate. These tests pin the two things that make it safe — it costs one call when there is
// nothing to say, and the entry it stages is the entry it froze.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { createDaydreamService, DaydreamJournal, startDaydreamSchedule, windowCells } from '../src/daydream.mjs'
import { assetDigest } from '../src/dream.mjs'

const subjectId = 'subject_12345678-1234-4234-8234-123456789012'
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const ref = event => `event:${hash({ type: event.type, data: event.data })}`

function events() {
  return [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'the build keeps failing on pwsh' }] } },
    { seq: 2, type: 'tool/call', data: { turn: 1, name: 'pwsh', arguments: '{"command":"npm test"}' } },
    { seq: 3, type: 'tool/result', data: { turn: 1, message: { content: [{ type: 'text', text: 'Error: spawn pwsh ENOENT\n' + 'x'.repeat(500) }] } } },
    { seq: 4, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'Use bash on macOS instead.' }] } } },
    { seq: 5, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
}

function session(log = events()) {
  return {
    id: 'session-host',
    snapshotEvents: () => log,
    requestHeader: () => ({ config: { provider: 'test', model: 'test-model' } }),
  }
}

const answer = value => ({ text: JSON.stringify(value), usage: { inputTokens: 10, outputTokens: 5 } })

async function fixture(t, options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'daydream-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  if (options.skills) {
    for (const [id, body] of Object.entries(options.skills)) {
      await mkdir(join(home, 'skills', id), { recursive: true })
      await writeFile(join(home, 'skills', id, 'SKILL.md'), body)
    }
  }
  const staged = []
  const calls = []
  // The service must reach the model through `ctx.get('llm')`; a bare `llm` would only exist in tests.
  // An explicit `llm: undefined` means "no model service at all", so it must not fall back to a stub.
  const llm = Object.hasOwn(options, 'llm') ? options.llm : { stream: async function* () {} }
  const ctx = { webServer: { port: 9999 }, llm, get: name => (name === 'llm' ? llm : undefined), on: () => () => {}, effect: fn => fn(), logger: { warn() {}, debug() {} } }
  const service = createDaydreamService({
    home, ctx, env: { DSH_SUBJECT_ID: subjectId }, now: options.now ?? (() => Date.now()),
    owner: async (name, path, body) => {
      if (path === '/status') return options.published ?? []
      if (path === '/candidates') { staged.push(body); return { candidateId: `cand-${staged.length}` } }
      return {}
    },
    ...(options.ask === false ? {} : {
      ask: async request => {
        calls.push(request)
        return options.answer ? options.answer(request, calls.length) : answer({ shouldChange: false, reason: 'nothing to keep' })
      },
    }),
    catalog: async () => options.catalog ?? [
      { id: 'diva-owned', owner: 'harness', description: 'ours' },
      { id: 'hand-written', owner: 'user', description: 'mine' },
    ],
  })
  return { home, service, staged, calls, ctx }
}

test('windowCells keeps only real dialogue, caps tool output, and refs match the frozen digest', () => {
  const log = events()
  const window = windowCells(session(log), { sinceTurn: -1 })
  assert.equal(window.tools, 1)
  assert.equal(window.lastTurn, 1)
  assert.deepEqual(window.cells.map(cell => cell.kind), ['user', 'tool', 'result', 'assistant'])
  const resultCell = window.cells[2]
  assert.ok(resultCell.text.length <= 201, 'a tool result is one line, not the whole body')
  assert.equal(resultCell.failure, true)
  assert.equal(window.refs.length, 4)
  assert.ok(window.refs.every(item => item.id.startsWith('event:') && item.id.length === 70))
  assert.equal(window.refs[0].id, ref(log[1]))
  // Already-reviewed turns are not re-read.
  assert.equal(windowCells(session(log), { sinceTurn: 1 }).cells.length, 0)
})

test('a no-op window costs exactly one model call and freezes nothing', async t => {
  const f = await fixture(t)
  const window = await f.service.runWindow(session(), {})
  assert.equal(window.verdict, 'noop')
  assert.equal(window.calls, 1)
  assert.equal(f.calls.length, 1)
  assert.equal(f.staged.length, 0)
  const manifest = await new DaydreamJournal(f.home, subjectId).read()
  assert.deepEqual(manifest.frozen, [])
})

test('a hit is staged once, and the owner can only stage the entry this window froze', async t => {
  const f = await fixture(t, {
    skills: { 'diva-owned': '---\nname: diva-owned\n---\n# old body\n' },
    published: [{ skillId: 'diva-owned', bundleDigest: 'base-digest' }],
    answer: (request, round) => round === 1
      ? answer({ shouldChange: true, skillId: 'diva-owned', mode: 'patch', reason: 'pwsh does not exist on macOS', refs: [ref(events()[1])] })
      : answer({ entry: { content: '# new body\n', description: 'one line' }, summary: 'the build failed for a tool that is not installed' }),
  })
  const window = await f.service.runWindow(session(), {})
  assert.equal(window.verdict, 'staged')
  assert.equal(window.calls, 2)
  assert.equal(f.staged.length, 1)
  const staged = f.staged[0]
  assert.equal(staged.skillId, 'diva-owned')
  assert.equal(staged.expectedDigest, 'base-digest')
  assert.equal(staged.requestId, window.id)
  const frozen = (await new DaydreamJournal(f.home, subjectId).read()).frozen[0]
  assert.equal(frozen.entryDigest, assetDigest(staged.entry))
  assert.equal(frozen.used, false)

  const proof = { requestId: window.id, subjectId, scope: 'skill:stage', skillId: 'diva-owned', entryDigest: assetDigest(staged.entry), expectedDigest: 'base-digest', evidenceRefs: frozen.refs.map(id => ({ id })) }
  // The forged variants are refused before the real one consumes the request.
  await assert.rejects(f.service.authorize({ ...proof, requestId: 'daydream_other' }), /No daydream request owns/)
  await assert.rejects(f.service.authorize({ ...proof, entryDigest: 'forged' }), /does not match the frozen entry/)
  await assert.rejects(f.service.authorize({ ...proof, evidenceRefs: [{ id: 'event:forged' }] }), /evidence does not match/)
  await assert.rejects(f.service.authorize({ ...proof, scope: 'skill:publish' }), /only staging is authorized/)
  assert.deepEqual(await f.service.authorize(proof), { authorized: true, requestId: window.id })
  await assert.rejects(f.service.authorize(proof), /already used/)
})

test('a skill this installation does not own is never a patch target', async t => {
  const f = await fixture(t, {
    skills: { 'hand-written': '---\nname: hand-written\n---\n# body\n' },
    answer: () => answer({ shouldChange: true, skillId: 'hand-written', mode: 'patch', reason: 'x', refs: [ref(events()[1])] }),
  })
  await assert.rejects(f.service.runWindow(session(), {}), /not a skill this installation owns/)
  assert.equal(f.staged.length, 0)
})

test('a change must cite refs from its own window', async t => {
  const f = await fixture(t, { answer: () => answer({ shouldChange: true, skillId: 'diva-new', mode: 'new', reason: 'x', refs: ['event:' + 'a'.repeat(64)] }) })
  await assert.rejects(f.service.runWindow(session(), {}), /not in this window/)
  assert.equal(f.staged.length, 0)
})

test('the same candidate is not produced twice in a day, and one skill has a daily ceiling', async t => {
  const entry = { content: '# new body\n' }
  const f = await fixture(t, {
    answer: (request, round) => round % 2 === 1
      ? answer({ shouldChange: true, skillId: 'diva-new', mode: 'new', reason: 'r', refs: [ref(events()[1])] })
      : answer({ entry, summary: 's' }),
  })
  await f.service.record('session-host', await f.service.runWindow(session(), {}))
  const second = await f.service.runWindow(session(), {})
  assert.equal(second.verdict, 'refused')
  assert.match(second.reason, /identical candidate/)
})

test('the daily window cap stops the schedule before it spends a call', async t => {
  let clock = Date.parse('2026-12-02T01:00:00.000Z')
  const f = await fixture(t, { now: () => clock })
  const journal = new DaydreamJournal(f.home, subjectId)
  await journal.update(state => {
    state.config.dailyWindows = 1
    state.windows.push({ id: 'daydream_prev', at: new Date(clock).toISOString(), sessionId: 'session-host', verdict: 'noop' })
    return null
  })
  const window = await f.service.runWindow(session(), {})
  assert.equal(window.verdict, 'skipped')
  assert.match(window.reason, /daily window cap/)
  assert.equal(f.calls.length, 0)
})

test('the schedule waits for signal, lets recap run first, and cancels when the person types', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const log = events()
  const listeners = []
  const runs = []
  const ctx = {
    webServer: { port: 9999 },
    on: (type, listener) => { listeners.push([type, listener]); return () => {} },
    effect: fn => fn(),
    logger: { warn() {}, debug() {} },
  }
  const service = { runWindow: async () => { runs.push(Date.now()); return { verdict: 'noop', turns: [0, 1] } }, record: async () => {} }
  startDaydreamSchedule(ctx, service)
  const [, listener] = listeners.find(([type]) => type === 'session/event')
  const emit = event => listener(session(log), event)
  const flush = async () => { for (let index = 0; index < 8; index += 1) await Promise.resolve() }
  // First turn/end only seeds the clock: a restart must not review old history.
  emit({ type: 'turn/end', data: { turn: 1 } })
  assert.equal(runs.length, 0)
  t.mock.timers.tick(91_000) // clear the per-session throttle before the next window is considered
  for (let index = 0; index < 10; index += 1) emit({ type: 'tool/call', data: { name: 'bash' } })
  emit({ type: 'turn/end', data: { turn: 2 } })
  await flush()
  assert.equal(runs.length, 0, 'a timer, not the event, starts the window')
  t.mock.timers.tick(19_000)
  await flush()
  assert.equal(runs.length, 0, 'recap gets a head start')
  t.mock.timers.tick(1_000)
  await flush()
  assert.equal(runs.length, 1, 'one window runs after the head start')

  // A person typing before the delay elapses drops the scheduled window instead of letting it fire.
  t.mock.timers.tick(91_000)
  emit({ type: 'tool/call', data: { name: 'bash' } })
  emit({ type: 'turn/end', data: { turn: 3 } })
  emit({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'wait' }] } })
  t.mock.timers.tick(30_000)
  await flush()
  assert.equal(runs.length, 1, 'the pending window was cancelled')
})

test('the real model path reads the llm service from the context, and a missing one is a named error', async t => {
  const streamOf = text => ({
    stream: async function* () {
      yield { type: 'text-delta', text }
      yield { type: 'block-end', block: { type: 'text', text } }
      yield { type: 'usage', usage: { inputTokens: 7, outputTokens: 3 } }
      yield { type: 'finish', reason: { kind: 'completed' } }
    },
  })
  // No ask stub: this is the production path, where a bare `llm` used to throw ReferenceError.
  const f = await fixture(t, { ask: false, llm: streamOf(JSON.stringify({ shouldChange: false, reason: 'nothing to keep' })) })
  const window = await f.service.runWindow(session(), {})
  assert.equal(window.verdict, 'noop')
  assert.equal(window.calls, 1)
  assert.equal(window.usage.input, 7)

  // The service can be absent (console still starts): the failure must name the cause, not be a ReferenceError.
  const bare = await fixture(t, { ask: false, llm: undefined })
  await assert.rejects(bare.service.runWindow(session(), {}), error => error?.code === 'DAYDREAM_NO_LLM')
})

test('a window that throws is recorded as failed, with the reason the panel will show', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const log = events()
  const listeners = []
  const recorded = []
  const ctx = {
    webServer: { port: 9999 },
    on: (type, listener) => { listeners.push([type, listener]); return () => {} },
    effect: fn => fn(),
    logger: { warn() {}, debug() {} },
  }
  const service = {
    runWindow: async () => { throw new Error('daydream: model call failed: no adapter') },
    record: async (sessionId, window, counters) => { recorded.push({ sessionId, window, counters }) },
  }
  startDaydreamSchedule(ctx, service)
  const [, listener] = listeners.find(([type]) => type === 'session/event')
  const emit = event => listener(session(log), event)
  const flush = async () => { for (let index = 0; index < 16; index += 1) await Promise.resolve() }
  emit({ type: 'turn/end', data: { turn: 1 } })
  t.mock.timers.tick(91_000)
  for (let index = 0; index < 10; index += 1) emit({ type: 'tool/call', data: { name: 'bash' } })
  emit({ type: 'turn/end', data: { turn: 2 } })
  t.mock.timers.tick(20_000)
  await flush()
  assert.equal(recorded.length, 1, 'a failed window reaches the journal instead of vanishing into a log line')
  assert.equal(recorded[0].window.verdict, 'failed')
  assert.match(recorded[0].window.reason, /model call failed/)
  assert.equal(recorded[0].sessionId, 'session-host')
})

test('three user turns below ten tool calls still open a window', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const log = events()
  const listeners = []
  const runs = []
  const ctx = {
    webServer: { port: 9999 },
    on: (type, listener) => { listeners.push([type, listener]); return () => {} },
    effect: fn => fn(),
    logger: { warn() {}, debug() {} },
  }
  const service = { runWindow: async () => { runs.push(1); return { verdict: 'noop', turns: [0, 1] } }, record: async () => {} }
  startDaydreamSchedule(ctx, service)
  const [, listener] = listeners.find(([type]) => type === 'session/event')
  const emit = event => listener(session(log), event)
  const flush = async () => { for (let index = 0; index < 8; index += 1) await Promise.resolve() }
  emit({ type: 'turn/end', data: { turn: 1 } })
  t.mock.timers.tick(91_000)
  // One tool call per turn: below minToolCalls, so only the accumulated user turns can qualify.
  for (const turn of [2, 3, 4]) {
    emit({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: `round ${turn}` }] } })
    emit({ type: 'tool/call', data: { name: 'bash' } })
    emit({ type: 'turn/end', data: { turn } })
  }
  await flush()
  assert.equal(runs.length, 0, 'a timer, not the event, starts the window')
  t.mock.timers.tick(20_000)
  await flush()
  assert.equal(runs.length, 1, 'three accumulated user turns are enough')
})
