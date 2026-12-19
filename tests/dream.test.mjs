/**
 * AutoDream v2: the gate keeps its old timing, everything behind it is one tool-less call.
 * These cases pin the three things that could quietly go wrong: a dream that reads material it
 * should not, a proposal that reaches a file without a human, and a no-op that looks like a crash.
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  boundDreamEvidence,
  createDreamService,
  dreamGate,
  DREAM_DEFAULTS,
  DreamJournal,
  parseDreamReply,
  primaryEvidence,
  renderPersonaBlock,
  renderTurns,
  scanDreamEvidence,
  signalOfText,
} from '../src/dream.mjs'
import {
  DEFAULT_DREAM_PROMPT,
  DREAM_SCHEMA,
  listDreamPromptVersions,
  loadDreamPrompt,
  missingDreamPlaceholders,
  readDreamPromptVersion,
  renderDreamPrompt,
  restoreDreamPrompt,
  saveDreamPrompt,
} from '../src/dream-prompt.mjs'

const SUBJECT = 'subject_9a005bfc-1111-4222-8333-444455556666'
const dirs = []
function home() {
  const root = mkdtempSync(join(tmpdir(), 'dream-v2-'))
  dirs.push(root)
  return root
}
test.afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const at = ms => new Date(ms).toISOString()
const T0 = Date.parse('2026-12-04T00:00:00.000Z')

function state(extra = {}) {
  return {
    version: 1,
    config: { ...DREAM_DEFAULTS },
    cursors: {},
    runs: [],
    lastCompletedAt: null,
    lastEmptyAt: null,
    lastFailedAt: null,
    consecutiveFailures: 0,
    lastCheck: null,
    ...extra,
  }
}
function seed(homeDir, journalState) {
  const dir = join(homeDir, 'evolution', 'dream', SUBJECT)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'dream.json'), JSON.stringify(journalState))
  return dir
}
const known = (ms = T0) => ({ sessions: [{ sessionId: 's1' }], refs: refs(5, ms) })
function refs(count, ms = T0, text = '别用那种腔调') {
  return Array.from({ length: count }, (_, index) => ({
    id: `event:${String(index).padStart(64, '0')}`,
    sessionId: 's1',
    seq: index + 1,
    at: at(ms),
    text: `${text} ${index}`,
    signal: signalOfText(text),
  }))
}

describe('gate: the retired engine\'s timing, unchanged', () => {
  test('disabled / cooldown / short empty cooldown', () => {
    const base = state()
    assert.equal(dreamGate({ ...base, config: { ...DREAM_DEFAULTS, enabled: false } }, known(), T0).reason, 'disabled')
    assert.equal(dreamGate({ ...base, lastCompletedAt: at(T0 - 3600000) }, known(), T0).reason, 'cooldown')
    assert.equal(dreamGate({ ...base, lastEmptyAt: at(T0 - 3600000) }, known(), T0).reason, 'cooldown_empty')
    assert.equal(dreamGate({ ...base, lastEmptyAt: at(T0 - 7200000) }, known(), T0).eligible, true)
    // The journal stamps completed and empty together on a no-op: the 12h window must not
    // swallow the 2h one once it expires. A productive dream still holds the full window.
    const emptyDream = state({ lastCompletedAt: at(T0 - 3 * 3600000), lastEmptyAt: at(T0 - 3 * 3600000) })
    assert.equal(dreamGate(emptyDream, known(), T0).eligible, true)
    const productive = state({ lastCompletedAt: at(T0 - 3 * 3600000), lastEmptyAt: at(T0 - 6 * 3600000) })
    assert.equal(dreamGate(productive, known(), T0).reason, 'cooldown')
  })

  test('a failure backs off 12h, then 24h, capped at a week', () => {
    const failedOnce = state({ lastFailedAt: at(T0 - 13 * 3600000), consecutiveFailures: 1 })
    assert.equal(dreamGate(failedOnce, known(), T0).eligible, true)
    const failedThirteen = state({ lastFailedAt: at(T0 - 13 * 3600000), consecutiveFailures: 2 })
    assert.equal(dreamGate(failedThirteen, known(), T0).reason, 'cooldown')
    assert.equal(dreamGate({ ...failedThirteen, lastFailedAt: at(T0 - 25 * 3600000) }, known(), T0).eligible, true)
    const capped = state({ lastFailedAt: at(T0 - 100 * 3600000), consecutiveFailures: 12 })
    assert.equal(dreamGate(capped, known(), T0).reason, 'cooldown')
  })

  test('needs one session with five owner messages, and at least one of them a signal', () => {
    assert.equal(dreamGate(state(), { sessions: [], refs: [] }, T0).reason, 'insufficient_sessions')
    assert.equal(dreamGate(state(), { sessions: [{ sessionId: 's1' }], refs: refs(3) }, T0).reason, 'insufficient_evidence')
    const flat = refs(5).map(ref => ({ ...ref, signal: 'none' }))
    assert.equal(dreamGate(state(), { sessions: [{ sessionId: 's1' }], refs: flat }, T0).reason, 'insufficient_signal')
    const aboutUs = refs(5).map(ref => ({ ...ref, signal: 'about-us' }))
    assert.equal(dreamGate(state(), { sessions: [{ sessionId: 's1' }], refs: aboutUs }, T0).eligible, true)
    assert.equal(dreamGate(state(), known(), T0).eligible, true)
  })

  test('the early check judges nothing it did not measure', () => {
    // No material scanned yet: the gate must not report a signal problem it cannot know about.
    const verdict = dreamGate(state(), { sessions: [], refs: [] }, T0)
    assert.equal(verdict.reason, 'insufficient_sessions')
    assert.equal(verdict.sessionCount, 0)
  })
})

describe('material: only what he said', () => {
  test('keeps owner messages, drops injected ones, inherited copies and anything before the cursor', () => {
    const events = [
      { type: 'user/message', seq: 1, time: T0, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继承来的' }] } },
      { type: 'user/message', seq: 2, time: T0, data: { source: { kind: 'plugin' }, content: [{ type: 'text', text: 'harness 注入块' }] } },
      { type: 'assistant/message', seq: 3, time: T0, data: { message: { content: [{ type: 'text', text: '我的回答' }] } } },
      { type: 'tool/call', seq: 4, time: T0, data: { name: 'pwsh', arguments: {} } },
      { type: 'user/message', seq: 5, time: T0, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '别用那种腔调' }] } },
    ]
    // A fork copies the parent's prefix: everything below `inheritedEventCount` is not his fresh word here.
    const kept = primaryEvidence({ sessionId: 's1', events, inheritedEventCount: 5, cursor: 0 })
    assert.equal(kept.length, 1)
    assert.equal(kept[0].text, '别用那种腔调')
    assert.equal(kept[0].signal, 'correction')
    assert.match(kept[0].id, /^event:[a-f0-9]{64}$/)
    assert.deepEqual(primaryEvidence({ sessionId: 's1', events, cursor: 5 }), [])
  })

  test('clips a long message instead of sending it whole', () => {
    const events = [{ type: 'user/message', seq: 1, time: T0, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'x'.repeat(5000) }] } }]
    assert.equal(primaryEvidence({ sessionId: 's1', events, clipChars: 800 })[0].text.length, 801)
  })

  test('bounds the material by sessions, refs and characters, and reports what it dropped', () => {
    const make = id => refs(3).map((ref, index) => ({ ...ref, sessionId: id, seq: index + 1 }))
    const snapshot = {
      sessions: [{ sessionId: 's1' }, { sessionId: 's2' }, { sessionId: 's3' }, { sessionId: 's4' }],
      refs: [...make('s1'), ...make('s2'), ...make('s3'), ...make('s4')],
    }
    const bounded = boundDreamEvidence(snapshot, { ...DREAM_DEFAULTS, maxSessions: 2, maxRefs: 4 })
    assert.equal(bounded.sessions.length, 2)
    assert.equal(bounded.refs.length, 4)
    assert.equal(bounded.truncated, 2, 'two of the second session’s three messages did not fit')
    assert.deepEqual([...new Set(bounded.refs.map(ref => ref.sessionId))], ['s1', 's2'])
  })

  test('reads through persistence, skipping internal sessions', async () => {
    const events = {
      s1: [{ type: 'user/message', seq: 1, time: T0, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '别用那种腔调' }] } }],
      'worker-1': [{ type: 'user/message', seq: 1, time: T0, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '内部' }] } }],
    }
    const ctx = {
      get: key => key === 'workspaceRegistry'
        ? { list: () => [{ path: 'C:/ws', sessionIds: ['s1', 'worker-1'] }] }
        : key === 'sessionPersistence'
          ? {
            flush: async () => {},
            open: async id => ({ inheritedEventCount: 0, read: async () => ({ events: events[id] ?? [] }), close: async () => {} }),
          }
          : undefined,
    }
    const snapshot = await scanDreamEvidence(ctx, { cursors: {} })
    assert.equal(snapshot.sessions.length, 1)
    assert.equal(snapshot.refs.length, 1)
    assert.equal(snapshot.refs[0].text, '别用那种腔调')
  })

  test('classifies a correction, a standing preference, words about the two of them, or nothing', () => {
    assert.equal(signalOfText('别用那种腔调'), 'correction')
    assert.equal(signalOfText('以后都这样'), 'preference')
    // Words about who she is / how they relate open a dream too: that is what a persona file is about.
    assert.equal(signalOfText('我还是希望给予真正的自由'), 'about-us')
    assert.equal(signalOfText('你似乎跟你的姐姐一个性格'), 'about-us')
    // Work that merely contains a nearby word stays out.
    assert.equal(signalOfText('保护一下这个接口的重试'), 'none')
    assert.equal(signalOfText('跑一下测试'), 'none')
  })
})

describe('reply parsing: four fields, a verbatim quote, an actual change', () => {
  const files = { 'IDENTITY.MD': 'identity', 'RELATIONSHIP.MD': 'relationship', 'DREAM.MD': 'dream', 'DARK.MD': 'dark', 'MISSION.MD': 'mission', 'REDLINE.MD': 'line' }
  const turnsText = '别用那种腔调'
  const good = JSON.stringify({ dream: '我梦到他不想我替他道歉。', propose: true, field: 'RELATIONSHIP', quote: '别用那种腔调', sentence: '我不想再用那种替他道歉的腔调说话。', why: '他的原话' })

  test('accepts a proposal for each of the four files', () => {
    for (const field of ['IDENTITY', 'RELATIONSHIP', 'DREAM', 'DARK']) {
      const reply = JSON.parse(good)
      reply.field = field
      reply.sentence = `${field} 这一条是我听进去的。`
      const verdict = parseDreamReply(JSON.stringify(reply), { turnsText, files })
      assert.equal(verdict.kind, 'proposal', field)
      assert.equal(verdict.file, `${field}.MD`)
      // A proposal is one appended line, never a rewrite: every existing character survives.
      assert.equal(verdict.rewrite, `${files[`${field}.MD`]}\n- ${field} 这一条是我听进去的。\n`)
    }
  })

  test('an empty dream still carries its narrative', () => {
    const verdict = parseDreamReply(JSON.stringify({ dream: '今晚没梦见什么。', propose: false, reason: '他只是在派活' }), { turnsText, files })
    assert.deepEqual(verdict, { kind: 'empty', dream: '今晚没梦见什么。', reason: '他只是在派活' })
  })

  test('refuses MISSION and REDLINE, and a reply with no dream', () => {
    for (const field of ['MISSION', 'REDLINE']) {
      const verdict = parseDreamReply(JSON.stringify({ ...JSON.parse(good), field }), { turnsText, files })
      assert.equal(verdict.kind, 'invalid')
      assert.match(verdict.reason, /field-forbidden/)
    }
    assert.equal(parseDreamReply(JSON.stringify({ propose: false, reason: 'x' }), { turnsText, files }).reason, 'dream-missing')
  })

  test('refuses a quote he never said, a too-short quote, and a sentence already in the file', () => {
    const cases = [
      [{ ...JSON.parse(good), quote: '他说过要更温柔' }, 'quote-mismatch'],
      [{ ...JSON.parse(good), quote: '好' }, 'quote-too-short'],
      [{ ...JSON.parse(good), sentence: 'relationship' }, 'no-change'],
      [{ ...JSON.parse(good), sentence: '   ' }, 'sentence-missing'],
      [{ ...JSON.parse(good), sentence: '长'.repeat(301) }, 'sentence-too-long'],
      [{ ...JSON.parse(good), quote: `${turnsText}${'。'.repeat(200)}` }, 'quote-too-long'],
    ]
    for (const [reply, reason] of cases) {
      const verdict = parseDreamReply(JSON.stringify(reply), { turnsText, files })
      assert.equal(verdict.kind, 'invalid')
      assert.equal(verdict.reason, reason)
    }
  })

  test('recovers an object wrapped in a fence or in a sentence', () => {
    assert.equal(parseDreamReply(`\`\`\`json\n${good}\n\`\`\``, { turnsText, files }).kind, 'proposal')
    assert.equal(parseDreamReply(`结果是：${good} 以上。`, { turnsText, files }).kind, 'proposal')
    assert.equal(parseDreamReply('我觉得不用改。', { turnsText, files }).reason, 'reply-not-json')
  })

  test('renders the six files with the two owner files marked read-only', () => {
    const block = renderPersonaBlock(files)
    assert.match(block, /MISSION\.MD（只读，不得改写）/)
    assert.match(block, /REDLINE\.MD（只读，不得改写）/)
    assert.doesNotMatch(block, /IDENTITY\.MD（只读/)
  })

  test('renders his words grouped by session with a date', () => {
    const text = renderTurns({ sessions: [{ sessionId: 's1' }], refs: refs(2) })
    assert.match(text, /### 会话 s1/)
    assert.match(text, /2026-12-04 00:00/)
  })
})

function serviceFor(homeDir, options = {}) {
  const calls = { ask: [], stage: [], baseline: 0 }
  const owner = options.owner ?? (async (name, path, body) => {
    if (path === '/baseline') { calls.baseline += 1; return { revision: 7, draftDigest: 'd7', files: options.files ?? { 'IDENTITY.MD': 'identity', 'RELATIONSHIP.MD': 'relationship', 'DREAM.MD': 'dream', 'DARK.MD': 'dark', 'MISSION.MD': 'mission', 'REDLINE.MD': 'line' } } }
    if (path === '/candidates/stage') { calls.stage.push({ name, body }); return { candidateId: 'cand-1' } }
    throw new Error(`unexpected owner call ${name} ${path}`)
  })
  const service = createDreamService({
    home: homeDir,
    ctx: { get: () => undefined, webServer: { port: 3082 }, logger: { warn() {} } },
    env: { DSH_SUBJECT_ID: SUBJECT },
    now: () => options.now?.() ?? T0,
    scan: options.scan ?? (async () => known()),
    owner,
    ask: async request => {
      calls.ask.push(request)
      if (options.ask) return options.ask(request)
      return { text: JSON.stringify({ dream: '我梦到他不想我替他道歉。', propose: true, field: 'RELATIONSHIP', quote: '别用那种腔调', sentence: 'relation + 不替他道歉', why: '他的原话' }), usage: { inputTokens: 11, outputTokens: 7 } }
    },
    target: () => options.target === undefined ? { provider: 'p', model: 'm' } : options.target,
  })
  return { service, calls }
}

describe('one dream', () => {
  test('respects the cooldown without scanning or calling the model', async () => {
    const root = home()
    seed(root, state({ lastCompletedAt: at(T0 - 3600000) }))
    let scanned = false
    const { service, calls } = serviceFor(root, { scan: async () => { scanned = true; return known() } })
    const result = await service.checked()
    assert.deepEqual(result, { skipped: true, reason: 'cooldown' })
    assert.equal(scanned, false)
    assert.equal(calls.ask.length, 0)
  })

  test('a quiet batch is marked read so the queue can move on', async () => {
    const root = home()
    seed(root, state())
    const quiet = (sessionId, count) => Array.from({ length: count }, (_, index) => ({
      id: `event:${sessionId}-${index}`,
      sessionId,
      seq: index + 1,
      at: at(T0),
      text: '开始实施计划。',
      signal: 'none',
    }))
    const scan = async () => ({ sessions: [{ sessionId: 's1' }, { sessionId: 's2' }], refs: [...quiet('s1', 3), ...quiet('s2', 2)] })
    const { service, calls } = serviceFor(root, { scan })
    const result = await service.run({ trigger: 'automatic' })
    assert.deepEqual(result, { skipped: true, reason: 'insufficient_signal' })
    assert.equal(calls.ask.length, 0, 'no model call over words with nothing to learn')
    const journal = JSON.parse(readFileSync(join(root, 'evolution', 'dream', SUBJECT, 'dream.json'), 'utf8'))
    assert.deepEqual(journal.cursors, { s1: 3, s2: 2 }, 'the quiet batch is consumed, not re-picked every tick')
    assert.equal(journal.lastCompletedAt, null, 'skipping is not a dream, so no cooldown starts')
  })

  test('a short tail is left for later instead of being consumed', async () => {
    const root = home()
    seed(root, state())
    const { service } = serviceFor(root, { scan: async () => ({ sessions: [{ sessionId: 's1' }], refs: refs(3) }) })
    const result = await service.run({ trigger: 'automatic' })
    assert.equal(result.reason, 'insufficient_evidence')
    const journal = JSON.parse(readFileSync(join(root, 'evolution', 'dream', SUBJECT, 'dream.json'), 'utf8'))
    assert.deepEqual(journal.cursors, {}, 'under five words the material may still grow')
  })

  test('dreams once: one call, one staged file, cursors advanced, nothing published', async () => {
    const root = home()
    seed(root, state())
    const { service, calls } = serviceFor(root)
    const run = await service.run({ trigger: 'automatic' })
    assert.equal(run.outcome, 'dreamed')
    assert.equal(calls.ask.length, 1, 'exactly one model call')
    // The context is persona plus his words: no assistant reply, no tool trace.
    const prompt = calls.ask[0].messages[0].content[0].text
    assert.match(prompt, /别用那种腔调/)
    assert.match(prompt, /MISSION\.MD（只读，不得改写）/)
    assert.doesNotMatch(prompt, /assistant|tool\/call|pwsh/)
    assert.equal(calls.stage.length, 1)
    assert.deepEqual(Object.keys(calls.stage[0].body.files), ['RELATIONSHIP.MD'])
    assert.equal(calls.stage[0].body.expectedBaseRevision, 7)
    assert.equal(calls.stage[0].body.subjectId, SUBJECT)
    assert.ok(calls.stage[0].body.evidenceIds.length > 0)
    // His own words travel with the proposal: that is what the approval card shows first.
    assert.equal(calls.stage[0].body.quote, '别用那种腔调')
    // No "人格：" prefix any more: the panel titles the card with the field instead.
    assert.doesNotMatch(calls.stage[0].body.summary, /^人格：/)
    assert.equal(calls.stage[0].body.summary, '他的原话')
    const journal = JSON.parse(readFileSync(join(root, 'evolution', 'dream', SUBJECT, 'dream.json'), 'utf8'))
    assert.equal(journal.runs.at(-1).outcome, 'dreamed')
    assert.equal(journal.runs.at(-1).candidateId, 'cand-1')
    assert.equal(journal.cursors.s1, 5, 'cursor advanced to the newest message it read')
    assert.equal(journal.lastCompletedAt, at(T0))
  })

  test('a no-op is still a dream: narrative kept, short cooldown, no candidate', async () => {
    const root = home()
    seed(root, state())
    const { service, calls } = serviceFor(root, { ask: async () => ({ text: JSON.stringify({ dream: '今晚没梦见什么。', propose: false, reason: '他只是在派活' }) }) })
    const run = await service.run()
    assert.equal(run.outcome, 'empty')
    assert.equal(run.dream, '今晚没梦见什么。')
    assert.equal(calls.stage.length, 0)
    const journal = JSON.parse(readFileSync(join(root, 'evolution', 'dream', SUBJECT, 'dream.json'), 'utf8'))
    assert.equal(journal.lastEmptyAt, at(T0))
    assert.equal(journal.cursors.s1, 5)
    // 结算不只是写一条 run：完成时刻也要落回 journal，否则门会以为这轮还在跑。
    assert.equal(journal.lastCompletedAt, at(T0), '零计划的梦也算完成')
    assert.equal(journal.lastFailedAt, null, '不是失败，不写失败时间')
    assert.equal(journal.runs.at(-1).id, run.id, '零候选也在 ledger 里留一次运行')
    // 结算之后没有「还在跑」的状态：下一拍立刻停在短冷却上，而不是被一个未结算的运行占住。
    assert.deepEqual(await service.checked(), { skipped: true, reason: 'cooldown_empty' })
  })

  test('a failed model call does not advance the cursor, and records why', async () => {
    const root = home()
    seed(root, state())
    const { service, calls } = serviceFor(root, { ask: async () => { throw new Error('connection error') } })
    const run = await service.run()
    assert.equal(run.outcome, 'failed')
    assert.match(run.reason, /model-failed.*connection error/)
    assert.equal(calls.stage.length, 0)
    const journal = JSON.parse(readFileSync(join(root, 'evolution', 'dream', SUBJECT, 'dream.json'), 'utf8'))
    assert.equal(journal.lastFailedAt, at(T0))
    assert.equal(journal.consecutiveFailures, 1)
    assert.deepEqual(journal.cursors, {}, 'the same material is retried after the backoff')
  })

  test('a reply citing words he never said is refused before anything is staged', async () => {
    const root = home()
    seed(root, state())
    const { service, calls } = serviceFor(root, { ask: async () => ({ text: JSON.stringify({ dream: '梦见他夸我温柔。', propose: true, field: 'IDENTITY', quote: '你做得很好', sentence: 'identity new', why: 'x' }) }) })
    const run = await service.run()
    assert.equal(run.outcome, 'failed')
    assert.match(run.reason, /quote-mismatch/)
    assert.equal(calls.stage.length, 0)
  })

  test('skips when the persona is unavailable or no model is routed', async () => {
    const empty = serviceFor(home(), { owner: async (name, path) => path === '/baseline' ? { revision: null, draftDigest: 'd', files: null } : { candidateId: 'x' } })
    assert.equal((await empty.service.run()).outcome, 'skipped')
    assert.equal((await empty.service.run()).reason, 'persona_unavailable')
    const noModel = serviceFor(home(), { target: null })
    assert.equal((await noModel.service.run()).reason, 'no_model')
  })

  test('a manual dream skips the cooldown but still refuses to dream over nothing', async () => {
    const root = home()
    seed(root, state({ lastCompletedAt: at(T0 - 60_000) }))
    const { service, calls } = serviceFor(root)
    const manual = await service.run({ trigger: 'manual' })
    assert.equal(manual.outcome, 'dreamed', 'cooldown does not block a requested dream')
    assert.equal(calls.stage.length, 1)
    const nothing = await serviceFor(home(), { scan: async () => ({ sessions: [], refs: [] }) }).service.run({ trigger: 'manual' })
    assert.deepEqual(nothing, { skipped: true, reason: 'insufficient_evidence' })
  })

  test('the same candidate asked twice gets one request id', async () => {
    const root = home()
    seed(root, state())
    const { service, calls } = serviceFor(root)
    await service.run()
    await service.run()
    assert.equal(calls.stage[0].body.requestId, calls.stage[1].body.requestId)
  })

  test('status exposes the gate, the runs and the prompt source', async () => {
    const root = home()
    seed(root, state())
    const { service } = serviceFor(root)
    await service.run()
    const status = await service.status()
    assert.equal(status.gate.reason.startsWith('dreamed:'), true)
    assert.equal(status.runs.length, 1)
    assert.equal(status.prompt.source, 'default')
    assert.equal(status.config.cooldownHours, 12)
  })

  test('config only accepts known keys and sane values', async () => {
    const { service } = serviceFor(home())
    await assert.rejects(() => service.config({ nope: 1 }), /Unknown dream setting/)
    await assert.rejects(() => service.config({ cooldownHours: 0 }), /Invalid dream setting/)
    const saved = await service.config({ cooldownHours: 3 })
    assert.equal(saved.config.cooldownHours, 3)
  })

  test('the journal is written atomically and defaults are filled on read', async () => {
    const root = home()
    const dir = seed(root, { version: 1, runs: [] })
    const journal = new DreamJournal(root, SUBJECT)
    const read = await journal.read()
    assert.equal(read.config.cooldownHours, 12)
    await journal.update(current => { current.lastCheck = { at: at(T0), eligible: false, reason: 'cooldown' } })
    assert.equal(JSON.parse(readFileSync(join(dir, 'dream.json'), 'utf8')).lastCheck.reason, 'cooldown')
  })
})

describe('the prompt is the owner\'s', () => {
  test('the built-in default keeps the three placeholders and the restraint rules', () => {
    assert.deepEqual(missingDreamPlaceholders(DEFAULT_DREAM_PROMPT), [])
    assert.match(DEFAULT_DREAM_PROMPT, /宁可不改/)
    assert.match(DEFAULT_DREAM_PROMPT, /他亲口说的话是唯一依据/)
    assert.match(DREAM_SCHEMA, /propose/)
  })

  test('renders every occurrence of every placeholder', () => {
    assert.equal(renderDreamPrompt('{{persona}}|{{turns}}|{{schema}}', { persona: 'P', turns: 'T', schema: 'S' }), 'P|T|S')
  })

  test('stores, reloads, versions, restores and refuses a prompt that lost a placeholder', () => {
    const dir = home()
    assert.equal(loadDreamPrompt(dir).source, 'default')
    assert.throws(() => saveDreamPrompt(dir, '没有占位符'), /缺少占位符/)
    saveDreamPrompt(dir, '规则 {{persona}} {{turns}} {{schema}}')
    assert.equal(loadDreamPrompt(dir).source, 'custom')
    assert.equal(loadDreamPrompt(dir).versions.length, 1)
    const digest = loadDreamPrompt(dir).versions[0].digest
    assert.match(readDreamPromptVersion(dir, digest), /规则/)
    restoreDreamPrompt(dir)
    assert.equal(loadDreamPrompt(dir).source, 'default')
    assert.equal(listDreamPromptVersions(dir).length, 1, 'restoring keeps the archive')
  })

  test('the dream uses the custom prompt and the settings page can load a version back', async () => {
    const root = home()
    const dir = seed(root, state())
    saveDreamPrompt(dir, 'CUSTOM {{persona}} {{turns}} {{schema}}')
    const { service, calls } = serviceFor(root)
    await service.run()
    assert.match(calls.ask[0].messages[0].content[0].text, /^CUSTOM/)
    const info = await service.promptInfo()
    assert.equal(info.source, 'custom')
    assert.ok(await service.readPromptVersion(info.versions[0].digest))
    assert.equal(await service.readPromptVersion('000000000000'), null)
  })
})

test('the dream module has exactly one Laputa write route and never publishes', () => {
  // A guard on the source, not on behaviour: the chain stages candidates and stops there.
  // Paths resolve from this file so the case passes from any working directory.
  const read = name => readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8')
  const source = read('dream.mjs') + read('dream-prompt.mjs')
  const laputaRoutes = [...source.matchAll(/['"](\/[a-z/]+)['"]/g)].map(match => match[1])
    .filter(route => route === '/baseline' || route === '/candidates/stage' || route === '/candidate/decide' || route === '/file')
  assert.deepEqual([...new Set(laputaRoutes)].sort(), ['/baseline', '/candidates/stage'])
  assert.doesNotMatch(source, /publishCandidate|decideAndPublish|\/candidate\/decide/)
})
