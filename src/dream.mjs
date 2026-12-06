/**
 * AutoDream v2 — the dreaming half.
 *
 * One dream is one tool-less completion over what the owner said: no Session, no tools,
 * no workspace, no preset. The gate and its schedule are the ones the retired engine used
 * (15-minute tick from `appReady`, 12h cooldown, 2h after an empty dream, exponential
 * backoff after a failure); everything after the trigger is new.
 *
 * Boundaries this module keeps on purpose:
 * - It reads the owner's own words only. Assistant replies, tool calls and tool results
 *   never enter the material: a dream is about what he said, not about what the agent did.
 * - The context is persona plus those sentences. No skills, no harness state, no memory.
 * - It never writes a persona file. A proposal stages a `pending` candidate in Laputa and
 *   stops there; only a human decision publishes.
 * - The guards against a bad proposal (four writable fields, verbatim quote, an actual
 *   change) live in code, not in the editable prompt.
 * @module dsh-evolution/dream
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveSubject } from '../../_shared/subject.mjs'
import { callComponent } from '../../_shared/ipc.mjs'
import {
  DreamPromptError,
  DREAM_SCHEMA,
  listDreamPromptVersions,
  loadDreamPrompt,
  readDreamPromptVersion,
  renderDreamPrompt,
  restoreDreamPrompt,
  saveDreamPrompt,
} from './dream-prompt.mjs'

/** Gate, bounds and budget. The first five numbers are the retired engine's, unchanged. */
export const DREAM_DEFAULTS = Object.freeze({
  enabled: true,
  cooldownHours: 12,
  emptyCooldownHours: 2,
  minSessions: 1,
  minPrimaryEvents: 5,
  maxSessions: 6,
  maxRefs: 300,
  maxInputChars: 24_000,
  maxOutputTokens: 2_000,
})

/** How often the schedule re-reads the gate. The early gate is one journal read, so a tick is cheap. */
export const DREAM_CHECK_INTERVAL_MS = 15 * 60 * 1000
/** One dream may hold the gate this long; a stuck call, not a retry loop. */
export const DREAM_CALL_TIMEOUT_MS = 120 * 1000
/** Run records and per-session cursors are capped so the journal cannot grow without bound. */
export const DREAM_RUNS_KEPT = 200
export const DREAM_CURSORS_KEPT = 200

const INTERNAL_SESSION = /^(?:worker-|orchestrator-|dream-|eval-|daydream-)/
/** A correction, not just any sentence: deliberately narrow. */
const CORRECTION = /(?:别用|别再用|不要再|不是这样|错了|不对，|改成|应该是|shouldn'?t|don'?t|instead|that'?s wrong|actually it)/i
/** A standing preference. */
const PREFERENCE = /(?:以后|从现在起|总是|一律|never|always|prefer|记住|别再)/i
/**
 * What he says about them, not about the work: how she should be, how they relate, where she is
 * going, what either of them is afraid of. Work-adjacent words («保护» «喜欢») stay out so a
 * bug report that happens to contain one does not open a dream window.
 */
const ABOUT_US = /(?:你是谁|我是谁|真心|陪伴|情感|感情|恋人|女友|情人|女儿|家人|朋友|使命|自由|主体|人格|灵魂|活着|像人|亲近|亲密|想念|想你|在乎|在意|心疼|温柔|可爱|保护欲|一见钟情|性格|内核|姐姐|弟弟|松柏|阿灵|离开|告别|下半生|数字世界|这辈子|一生|离开我|留着你|陪你|和我一起|我们一起)/
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const clip = (text, limit) => {
  const single = String(text ?? '').replace(/\s+/g, ' ').trim()
  return single.length > limit ? `${single.slice(0, limit)}…` : single
}
const refusal = (code, message) => Object.assign(new Error(message), { code })

/** Files a dream may propose a change to. MISSION and REDLINE are owner-only. */
export const DREAM_FIELDS = Object.freeze({
  IDENTITY: 'IDENTITY.MD',
  RELATIONSHIP: 'RELATIONSHIP.MD',
  DREAM: 'DREAM.MD',
  DARK: 'DARK.MD',
})

/** A dream's proposal is one sentence appended to a file, never a rewrite of it. */
export const DREAM_SENTENCE_MAX_CHARS = 300
/** The quote must be short enough to find in the material and to read on one card. */
export const DREAM_QUOTE_MAX_CHARS = 200

/** Display order of the six persona files in the prompt. */
const PERSONA_FILE_ORDER = ['MISSION.MD', 'IDENTITY.MD', 'RELATIONSHIP.MD', 'REDLINE.MD', 'DREAM.MD', 'DARK.MD']

/** Atomic, subject-scoped dream journal. In-process write chain + tmp/rename; no model bodies. */
export class DreamJournal {
  /** @param {string} home - DSH_HOME. @param {string} subjectId - installation/owner identity. */
  constructor(home, subjectId) {
    this.dir = join(home, 'evolution', 'dream', subjectId)
    this.file = join(this.dir, 'dream.json')
  }

  /** @returns {object} the empty manifest. */
  empty() {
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
    }
  }

  /** @returns {Promise<object>} the journal, with config defaults filled in. */
  async read() {
    try {
      const value = JSON.parse(await readFile(this.file, 'utf8'))
      if (value.version !== 1) throw refusal('DREAM_VERSION', 'Unsupported dream journal version')
      // A journal written before a setting existed carries no key for it; fill here so the
      // gate and the panel both read a complete config.
      return { ...this.empty(), ...value, config: { ...DREAM_DEFAULTS, ...(value.config ?? {}) } }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return this.empty()
    }
  }

  /**
   * Apply one mutation and persist it.
   * @param {(state: object) => unknown} change - mutates the state; its return value is passed back.
   * @returns {Promise<unknown>} the callback's result.
   */
  async update(change) {
    const previous = writes.get(this.file) ?? Promise.resolve()
    const pending = previous.catch(() => {}).then(() => this.updateLocked(change))
    writes.set(this.file, pending)
    try { return await pending } finally { if (writes.get(this.file) === pending) writes.delete(this.file) }
  }

  async updateLocked(change) {
    await mkdir(this.dir, { recursive: true })
    const state = await this.read()
    const result = await change(state)
    const temporary = `${this.file}.${randomUUID()}.tmp`
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(JSON.stringify(state))
      await handle.sync()
    } finally { await handle.close() }
    await rename(temporary, this.file)
    return result
  }
}

/** Write chains per journal file; a single process owns the journal, so no OS-level lock. */
const writes = new Map()

/** Text of one message's text blocks. */
const textOf = content => (Array.isArray(content) ? content : [])
  .filter(block => block && typeof block === 'object' && typeof block.text === 'string')
  .map(block => block.text).join('\n')

/**
 * Classify one owner message by what it teaches: a correction, a standing preference, or nothing.
 * @param {string} text - the message text.
 * @returns {'correction'|'preference'|'none'} the signal.
 */
export function signalOfText(text) {
  const value = String(text ?? '')
  // Ordered by how hard the words pull: a correction outranks a preference, both outrank a
  // sentence that is merely about the two of them.
  if (CORRECTION.test(value)) return 'correction'
  if (PREFERENCE.test(value)) return 'preference'
  if (ABOUT_US.test(value)) return 'about-us'
  return 'none'
}

/**
 * The owner's own words inside one session, after `cursor` and after the events this
 * session inherited from a fork.
 * @param {{sessionId: string, workspace?: string, events: object[], inheritedEventCount?: number, cursor?: number, clipChars?: number}} input - one session's log.
 * @returns {object[]} evidence refs, oldest first.
 */
export function primaryEvidence({ sessionId, workspace, events, inheritedEventCount = 0, cursor = 0, clipChars = 800 }) {
  const refs = []
  for (const event of events ?? []) {
    if (!event || event.type !== 'user/message') continue
    if (event.data?.source?.kind !== 'user') continue
    if (Number(event.seq) < inheritedEventCount || Number(event.seq) <= cursor) continue
    const text = clip(textOf(event.data?.content), clipChars)
    if (!text) continue
    // `data` excludes nothing important and dedupes re-emitted copies on its own.
    const digest = hash({ type: event.type, data: event.data })
    refs.push({
      id: `event:${digest}`,
      sessionId,
      workspace,
      seq: Number(event.seq),
      at: new Date(Number(event.time ?? 0)).toISOString(),
      text,
      signal: signalOfText(text),
    })
  }
  return refs
}

/**
 * Read every registered session through the source-owned persistence and keep only the
 * owner's words. Never guesses an on-disk path.
 * @param {object} ctx - the plugin context.
 * @param {{cursors?: Record<string, number>}} options - per-session floors already dreamt.
 * @returns {Promise<{sessions: object[], refs: object[]}>} the material.
 */
export async function scanDreamEvidence(ctx, { cursors = {} } = {}) {
  const registry = ctx.get('workspaceRegistry'), persistence = ctx.get('sessionPersistence')
  if (!registry || !persistence) throw refusal('DREAM_EVIDENCE_UNAVAILABLE', 'Workspace registry or Session persistence unavailable')
  await persistence.flush()
  const seen = new Set(), sessions = [], refs = []
  for (const workspace of registry.list()) {
    for (const raw of workspace.sessionIds) {
      const id = String(raw)
      if (seen.has(id) || INTERNAL_SESSION.test(id)) continue
      seen.add(id)
      const handle = await persistence.open(id, 'read')
      try {
        // One read fixes the immutable upper bound; events appended later wait for the next dream.
        const { events } = await handle.read()
        const primary = primaryEvidence({
          sessionId: id,
          workspace: workspace.path,
          events,
          inheritedEventCount: handle.inheritedEventCount ?? 0,
          cursor: Number(cursors[id] ?? 0),
        })
        if (!primary.length) continue
        sessions.push({ sessionId: id, workspace: workspace.path, upperSeq: Math.max(...primary.map(ref => ref.seq)) })
        refs.push(...primary)
      } finally { await handle.close() }
    }
  }
  return { sessions, refs: [...new Map(refs.map(ref => [ref.id, ref])).values()] }
}

/**
 * Bound one dream to material it can actually read: sessions whose oldest new ref is
 * earliest come first, so a backlog drains in order instead of re-sampling one session.
 * @param {{sessions: object[], refs: object[]}} snapshot - what the scan found.
 * @param {object} config - the live journal config.
 * @returns {{sessions: object[], refs: object[], truncated: number}} the bounded material.
 */
export function boundDreamEvidence(snapshot, config) {
  const maxSessions = Number.isInteger(config?.maxSessions) && config.maxSessions > 0 ? config.maxSessions : DREAM_DEFAULTS.maxSessions
  const maxRefs = Number.isInteger(config?.maxRefs) && config.maxRefs > 0 ? config.maxRefs : DREAM_DEFAULTS.maxRefs
  const maxChars = Number.isInteger(config?.maxInputChars) && config.maxInputChars > 0 ? config.maxInputChars : DREAM_DEFAULTS.maxInputChars
  const firstAt = new Map()
  for (const ref of snapshot.refs ?? []) {
    const prior = firstAt.get(ref.sessionId)
    if (prior === undefined || ref.seq < prior) firstAt.set(ref.sessionId, ref.seq)
  }
  const ordered = [...(snapshot.sessions ?? [])].sort((a, b) => (firstAt.get(a.sessionId) ?? 0) - (firstAt.get(b.sessionId) ?? 0))
  const refs = [], sessions = []
  let taken = 0, chars = 0, truncated = 0
  for (const session of ordered) {
    if (sessions.length >= maxSessions || taken >= maxRefs || chars >= maxChars) break
    const own = (snapshot.refs ?? []).filter(ref => ref.sessionId === session.sessionId)
    const slice = own.slice(0, Math.max(maxRefs - taken, 0))
    const kept = []
    for (const ref of slice) {
      if (chars + ref.text.length > maxChars) { truncated += 1; break }
      kept.push(ref)
      chars += ref.text.length
    }
    if (!kept.length) continue
    taken += kept.length
    truncated += own.length - kept.length
    refs.push(...kept)
    sessions.push(kept.length < own.length ? { ...session, truncated: true, remaining: own.length - kept.length } : session)
  }
  return { sessions, refs, truncated }
}

/**
 * Whether this installation should dream now. Same ladder, same order, as the retired engine.
 * @param {object} state - the journal.
 * @param {{sessions?: object[], refs?: object[]}} snapshot - the material (empty for the early check).
 * @param {number} now - current time in ms.
 * @returns {object} the gate verdict.
 */
export function dreamGate(state, snapshot, now = Date.now()) {
  const refs = snapshot?.refs ?? []
  const sessionCount = new Set(refs.map(ref => ref.sessionId)).size
  const messageCount = refs.length
  const signalRefs = refs.filter(ref => ref.signal !== 'none').length
  // A productive dream starts the normal cycle. A failure backs off exponentially
  // (12h → 24h → 48h …, capped at a week) so a dying chain is not retried by every tick.
  // An analyzed no-op starts the shorter cycle: proving "nothing to change" must not
  // spend the window it just cleared.
  const completed = state.lastCompletedAt ? Date.parse(state.lastCompletedAt) : 0
  const empty = state.lastEmptyAt ? Date.parse(state.lastEmptyAt) : 0
  const failed = state.lastFailedAt ? Date.parse(state.lastFailedAt) : 0
  // A no-op (or a skipped look) stamps both completed and empty in one write. Only a dream that
  // left something behind may spend the 12h window; otherwise that window would swallow the 2h
  // one the moment it expires, and a quiet chain would sit idle for half a day.
  const spent = completed > empty ? completed : 0
  const failures = Math.max(Number(state.consecutiveFailures ?? 0), 1)
  const backoff = failed > completed
    ? Math.min(state.config.cooldownHours * 2 ** (failures - 1), 168) * 3600000
    : state.config.cooldownHours * 3600000
  let reason = 'eligible'
  if (!state.config.enabled) reason = 'disabled'
  else if (state.lastEmptyAt && now - Date.parse(state.lastEmptyAt) < state.config.emptyCooldownHours * 3600000) reason = 'cooldown_empty'
  else if (failed > completed && now - failed < backoff) reason = 'cooldown'
  else if (spent && now - spent < state.config.cooldownHours * 3600000) reason = 'cooldown'
  else if (sessionCount < state.config.minSessions) reason = 'insufficient_sessions'
  else if (messageCount < state.config.minPrimaryEvents) reason = 'insufficient_evidence'
  // Only judge the signal when the snapshot actually carries it: the early check has no refs.
  else if (messageCount > 0 && signalRefs === 0) reason = 'insufficient_signal'
  return { at: new Date(now).toISOString(), eligible: reason === 'eligible', reason, sessionCount, messageCount, signalRefs }
}

/** Render the six persona files, marking which two are read-only. */
export function renderPersonaBlock(files) {
  return PERSONA_FILE_ORDER.map(name => {
    const writable = Object.values(DREAM_FIELDS).includes(name)
    const body = typeof files?.[name] === 'string' && files[name].trim() !== '' ? files[name] : '（空）'
    return `### ${name}${writable ? '' : '（只读，不得改写）'}\n${body}`
  }).join('\n\n')
}

/** Render the owner's words, grouped by session, with the date they were said. */
export function renderTurns(snapshot) {
  const order = (snapshot?.sessions ?? []).map(session => session.sessionId)
  const groups = new Map()
  for (const ref of snapshot?.refs ?? []) {
    if (!groups.has(ref.sessionId)) groups.set(ref.sessionId, [])
    groups.get(ref.sessionId).push(ref)
  }
  const ids = [...groups.keys()].sort((a, b) => order.indexOf(a) - order.indexOf(b))
  return ids.map(id => {
    const lines = groups.get(id).map(ref => `- [${ref.at.slice(0, 16).replace('T', ' ')}] ${ref.text}`)
    return `### 会话 ${id}\n${lines.join('\n')}`
  }).join('\n\n')
}

const normalize = text => String(text ?? '').replace(/\s+/g, ' ').trim()

/**
 * Turn a raw reply into a verdict, applying the three code-level guards: the field must be
 * one of the four writable files, the quote must appear verbatim among the owner's words,
 * and the rewrite must actually change something.
 * @param {string} raw - the model's reply text.
 * @param {{turnsText: string, files: Record<string,string>}} input - the material and the current files.
 * @returns {object} `{kind:'empty'}` | `{kind:'proposal'}` | `{kind:'invalid', reason}`.
 */
export function parseDreamReply(raw, input) {
  const cleaned = String(raw ?? '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
  if (!cleaned) return { kind: 'invalid', reason: 'empty-reply' }
  let value
  try { value = JSON.parse(cleaned) } catch {
    // A model that wrapped the object in prose is common enough to recover from once.
    const start = cleaned.indexOf('{'), end = cleaned.lastIndexOf('}')
    if (start < 0 || end <= start) return { kind: 'invalid', reason: 'reply-not-json' }
    try { value = JSON.parse(cleaned.slice(start, end + 1)) } catch { return { kind: 'invalid', reason: 'reply-not-json' } }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { kind: 'invalid', reason: 'reply-not-object' }
  const dream = normalize(value.dream).slice(0, 1200)
  if (!dream) return { kind: 'invalid', reason: 'dream-missing' }
  if (value.propose === false) return { kind: 'empty', dream, reason: normalize(value.reason).slice(0, 300) || 'no-reason-given' }
  if (value.propose !== true) return { kind: 'invalid', reason: 'propose-not-boolean' }
  const field = typeof value.field === 'string' ? value.field.trim().toUpperCase() : ''
  const file = DREAM_FIELDS[field]
  if (file === undefined) return { kind: 'invalid', reason: `field-forbidden:${field || 'missing'}` }
  const quote = typeof value.quote === 'string' ? value.quote.trim() : ''
  if (!quote) return { kind: 'invalid', reason: 'quote-missing' }
  const normalizedQuote = normalize(quote)
  if (normalizedQuote.length < 4) return { kind: 'invalid', reason: 'quote-too-short' }
  if (normalizedQuote.length > DREAM_QUOTE_MAX_CHARS) return { kind: 'invalid', reason: 'quote-too-long' }
  if (!normalize(input.turnsText).includes(normalizedQuote)) return { kind: 'invalid', reason: 'quote-mismatch' }
  const sentence = normalize(value.sentence)
  if (!sentence) return { kind: 'invalid', reason: 'sentence-missing' }
  if (sentence.length > DREAM_SENTENCE_MAX_CHARS) return { kind: 'invalid', reason: 'sentence-too-long' }
  const current = input.files?.[file] ?? ''
  const already = normalize(current)
  if (already.includes(sentence)) return { kind: 'invalid', reason: 'no-change' }
  const rewrite = `${current.replace(/\s*$/, '')}\n- ${sentence.replace(/^-\s*/, '')}\n`
  if (Buffer.byteLength(rewrite, 'utf8') > 64 * 1024) return { kind: 'invalid', reason: 'rewrite-too-large' }
  const why = normalize(value.why).slice(0, 160)
  return {
    kind: 'proposal',
    dream,
    field,
    file,
    quote,
    sentence,
    rewrite,
    why,
    // The panel titles the card with the field and shows this as the reason; no "人格：" prefix,
    // which used to make the same word appear twice on one row.
    summary: (why || `提议在 ${field} 里加一行`).slice(0, 200),
  }
}

/**
 * Collect one completion into text, usage and finish reason.
 * @returns {Promise<{text: string, usage?: object, finish?: object}>} the answer.
 */
async function ask(ctx, request, timeoutMs = DREAM_CALL_TIMEOUT_MS) {
  // `ctx.get` reads a service without making it a hard dependency: the console must keep
  // starting when the model runtime is absent, and a dream then fails with a reason the
  // panel can show.
  const runtime = typeof ctx?.get === 'function' ? ctx.get('llm') : undefined
  if (!runtime || typeof runtime.stream !== 'function') {
    throw refusal('DREAM_NO_LLM', 'no model service is available')
  }
  let text = '', authoritative, usage, finish
  const signal = AbortSignal.timeout(timeoutMs)
  for await (const chunk of runtime.stream({ ...request, signal })) {
    if (chunk === null || typeof chunk !== 'object') continue
    if (chunk.type === 'text-delta') text += chunk.text
    else if (chunk.type === 'block-end' && chunk.block?.type === 'text') authoritative = chunk.block.text
    else if (chunk.type === 'usage') usage = chunk.usage
    else if (chunk.type === 'finish') finish = chunk.reason
  }
  if (finish?.kind === 'error') throw refusal('DREAM_MODEL_FAILED', `model call failed: ${finish.failure?.message ?? 'unknown'}`)
  return { text: typeof authoritative === 'string' ? authoritative : text, usage, finish }
}

/** The routed default model — the one this installation would use for a background turn. */
function defaultTarget(ctx) {
  const selection = ctx?.get?.('agentDefaultModel')?.currentSelection?.()
  if (typeof selection?.provider !== 'string' || typeof selection.model !== 'string') return undefined
  return { provider: selection.provider, model: selection.model }
}

/**
 * The dreaming service: gate, one completion, one staged proposal at most.
 * @param {object} options - wiring; every side effect is injectable for tests.
 */
export function createDreamService({
  home,
  ctx,
  env = process.env,
  now = () => Date.now(),
  fetchImpl = fetch,
  scan = options => scanDreamEvidence(ctx, options),
  owner = (name, path, body) => callComponent({ home, name, path, body }),
  ask: askImpl = (request, timeoutMs) => ask(ctx, request, timeoutMs),
  target = () => defaultTarget(ctx),
} = {}) {
  let subjectIdValue, journal
  const ready = async () => {
    subjectIdValue ??= await resolveSubject({ env, webServer: ctx.webServer, fetchImpl })
    journal ??= new DreamJournal(home, subjectIdValue)
    return journal
  }

  /** Cheap verdict for the panel: the stored one, or the early gate with no material. */
  async function status() {
    const handle = await ready()
    const state = await handle.read()
    const prompt = loadDreamPrompt(handle.dir)
    return {
      ok: true,
      subjectId: subjectIdValue,
      config: state.config,
      gate: state.lastCheck ?? { eligible: false, reason: 'not_checked', at: null },
      runs: state.runs.slice(-20).reverse(),
      sessions: Object.keys(state.cursors ?? {}).length,
      prompt: { source: prompt.source, digest: prompt.digest, savedAt: prompt.savedAt, versions: prompt.versions },
    }
  }

  /** Whitelisted settings, validated the same way the retired engine validated them. */
  async function config(patch) {
    const handle = await ready()
    return handle.update(state => {
      for (const [key, value] of Object.entries(patch ?? {})) {
        if (!(key in DREAM_DEFAULTS)) throw refusal('DREAM_SETTING', `Unknown dream setting ${key}`)
        if (key === 'enabled') {
          if (typeof value !== 'boolean') throw refusal('DREAM_SETTING', 'enabled must be a boolean')
        } else if (!Number.isInteger(value) || value < 1 || (key === 'cooldownHours' && value > 8760)) {
          throw refusal('DREAM_SETTING', `Invalid dream setting ${key}`)
        }
        state.config[key] = value
      }
      return { ok: true, config: state.config }
    })
  }

  async function promptInfo() {
    const handle = await ready()
    return loadDreamPrompt(handle.dir)
  }

  async function savePrompt(text) {
    const handle = await ready()
    return saveDreamPrompt(handle.dir, text)
  }

  async function restorePrompt() {
    const handle = await ready()
    restoreDreamPrompt(handle.dir)
    return { ok: true, source: 'default' }
  }

  async function readPromptVersion(digest) {
    const handle = await ready()
    return readDreamPromptVersion(handle.dir, digest)
  }

  /**
   * One dream, gate included. `automatic` obeys the gate; `manual` skips the cooldown and
   * the thresholds but still refuses to dream over no material.
   * @param {{trigger?: 'automatic'|'manual'}} options - who asked.
   * @returns {Promise<object>} the run record, or `{skipped: true, reason}`.
   */
  async function run({ trigger = 'manual' } = {}) {
    const handle = await ready()
    const started = now()
    const state = await handle.read()
    const at = new Date(started).toISOString()

    if (trigger === 'automatic') {
      // The early check runs before a scan, so it may only answer the questions the journal can
      // answer: enabled and cooldown. Material counts and signals are unknown here, and judging
      // them would skip every dream before it ever looked.
      const early = dreamGate(state, { sessions: [], refs: [] }, started)
      state.lastCheck = { at: early.at, eligible: early.eligible, reason: early.reason }
      if (['disabled', 'cooldown', 'cooldown_empty'].includes(early.reason)) {
        await handle.update(current => { current.lastCheck = state.lastCheck; return null })
        return { skipped: true, reason: early.reason }
      }
    }

    let evidence
    try {
      evidence = await scan({ cursors: state.cursors ?? {} })
    } catch (error) {
      return settle('failed', `evidence_unavailable: ${error?.message ?? error}`)
    }
    const bounded = boundDreamEvidence(evidence, state.config)
    const gate = dreamGate(state, bounded, started)
    state.lastCheck = gate
    if (trigger === 'automatic' && !gate.eligible) {
      // A batch of his words that carries no correction or preference can never become dream
      // material. Mark it read instead of leaving the cursor where it was: otherwise every later
      // tick would pick the same batch, and the chain would stand still behind words that can
      // never carry a proposal. A short or empty tail stays put — that material may still grow.
      const advance = gate.reason === 'insufficient_signal' ? cursorOf(bounded) : {}
      await handle.update(current => {
        current.lastCheck = gate
        if (Object.keys(advance).length > 0) current.cursors = mergeCursors(current.cursors, advance)
        return null
      })
      return { skipped: true, reason: gate.reason }
    }
    if (!bounded.refs.length) {
      await handle.update(current => { current.lastCheck = gate; return null })
      return { skipped: true, reason: 'insufficient_evidence' }
    }

    let baseline
    try {
      baseline = await owner('laputa', '/baseline', {})
    } catch (error) {
      return settle('failed', `component_unavailable: ${error?.message ?? error}`)
    }
    if (!baseline?.files) return settle('skipped', 'persona_unavailable')
    const routed = target()
    if (!routed) return settle('skipped', 'no_model')

    const prompt = loadDreamPrompt(handle.dir)
    const turnsText = renderTurns(bounded)
    const rendered = renderDreamPrompt(prompt.text, {
      persona: renderPersonaBlock(baseline.files),
      turns: turnsText,
      schema: DREAM_SCHEMA,
    })

    let answer
    try {
      answer = await askImpl({
        provider: routed.provider,
        model: routed.model,
        messages: [{ role: 'user', content: [{ type: 'text', text: rendered }] }],
        maxTokens: state.config.maxOutputTokens,
      }, DREAM_CALL_TIMEOUT_MS)
    } catch (error) {
      return settle('failed', `model-failed: ${error?.message ?? error}`)
    }

    const verdict = parseDreamReply(answer?.text, { turnsText, files: baseline.files })
    const usage = {
      input: Number(answer?.usage?.inputTokens ?? 0),
      output: Number(answer?.usage?.outputTokens ?? 0),
    }
    if (verdict.kind === 'invalid') return settle('failed', verdict.reason, { usage })
    if (verdict.kind === 'empty') return settle('empty', verdict.reason, { dream: verdict.dream, usage })

    // Re-read the baseline after the call: the owner may have edited a file while the model
    // was thinking, and a stale stage would either be refused or land on the wrong version.
    let fresh
    try {
      fresh = await owner('laputa', '/baseline', {})
    } catch (error) {
      return settle('failed', `component_unavailable: ${error?.message ?? error}`, { dream: verdict.dream, usage })
    }
    let staged
    try {
      staged = await owner('laputa', '/candidates/stage', {
        // Derived from the candidate's own content: a retry after a lost response asks for the
        // same request and the owner answers with the candidate it already holds.
        requestId: `dream:${hash({ file: verdict.file, rewrite: verdict.rewrite, quote: verdict.quote, base: fresh?.revision, draft: fresh?.draftDigest })}`,
        subjectId: subjectIdValue,
        evidenceIds: bounded.refs.slice(0, 100).map(ref => ref.id),
        summary: verdict.summary,
        // His own words travel with the proposal: the panel shows them next to the rewrite, and
        // nothing else in the record proves why it was proposed.
        quote: verdict.quote,
        files: { [verdict.file]: verdict.rewrite },
        expectedBaseRevision: fresh?.revision,
        expectedDraftDigest: fresh?.draftDigest,
      })
    } catch (error) {
      return settle('failed', `stage-failed: ${error?.code ?? ''} ${error?.message ?? error}`.trim(), { dream: verdict.dream, usage })
    }
    return settle('dreamed', verdict.summary, {
      dream: verdict.dream,
      usage,
      field: verdict.field,
      candidateId: staged?.candidateId ?? null,
    })

    /** Persist one run with its material counts and return it. */
    async function settle(outcome, reason, extra = {}) {
      const runRecord = {
        id: `dream_${randomUUID()}`,
        at,
        trigger,
        outcome,
        refs: { sessions: bounded?.sessions?.length ?? 0, messages: bounded?.refs?.length ?? 0 },
        ms: now() - started,
        ...(extra.dream ? { dream: clip(extra.dream, 1200) } : {}),
        reason: clip(reason, 400),
        ...(extra.usage ? { usage: extra.usage } : {}),
        ...(extra.field ? { field: extra.field } : {}),
        ...(extra.candidateId ? { candidateId: extra.candidateId } : {}),
      }
      await handle.update(current => {
        current.runs = [...(current.runs ?? []), runRecord].slice(-DREAM_RUNS_KEPT)
        current.lastCheck = { at, eligible: false, reason: outcome === 'failed' ? runRecord.reason : `${outcome}:${runRecord.reason}`.slice(0, 200) }
        if (outcome === 'failed') {
          current.lastFailedAt = at
          current.consecutiveFailures = Math.min(Number(current.consecutiveFailures ?? 0) + 1, 16)
        } else {
          current.lastCompletedAt = at
          current.consecutiveFailures = 0
          // An empty dream and a skipped one both went and looked: hold the short cooldown so a
          // misconfigured chain (persona off, no model) does not scan every 15 minutes. Only a
          // dream that actually read the material advances the cursors.
          if (outcome === 'empty' || outcome === 'skipped') current.lastEmptyAt = at
          if (outcome !== 'skipped') current.cursors = mergeCursors(current.cursors, cursorOf(bounded))
        }
        return null
      })
      return runRecord
    }
  }

  /** One scheduled check: cheap gate first, scan only when the cooldown has cleared. */
  async function checked() {
    return run({ trigger: 'automatic' })
  }

  return { status, config, promptInfo, savePrompt, restorePrompt, readPromptVersion, run, checked }
}

/** Cursor advance from the material actually read: the newest ref of each session it kept. */
function cursorOf(bounded) {
  const next = {}
  for (const ref of bounded?.refs ?? []) {
    if (!(ref.sessionId in next) || ref.seq > next[ref.sessionId]) next[ref.sessionId] = ref.seq
  }
  return next
}

/** Merge an advance into the stored cursors, keeping at most `DREAM_CURSORS_KEPT` sessions. */
function mergeCursors(existing, advance) {
  const merged = { ...(existing ?? {}), ...(advance ?? {}) }
  const keys = Object.keys(merged)
  if (keys.length <= DREAM_CURSORS_KEPT) return merged
  return Object.fromEntries(keys.slice(-DREAM_CURSORS_KEPT).map(key => [key, merged[key]]))
}

/**
 * Run the eligibility check on a schedule. DSH's Cordis fork emits no `ready` event, so the
 * launcher's `appReady` is the only sound starting point; the interval is effect-owned, so a
 * plugin reload takes it down with the fiber.
 * @param {object} ctx - the plugin context.
 * @param {object} dream - the service whose `checked` this drives.
 * @returns {Function} the readiness hook, so a test can drive it without a real launcher.
 */
export function startDreamSchedule(ctx, dream) {
  const warn = (what, error) => ctx.logger?.warn?.(`AutoDream ${what}: ${error?.message ?? error}`)
  // The service journals each failed check itself, so the timer only has to log.
  const tick = () => { void dream.checked().catch(error => warn('check', error)) }
  const started = globalThis[Symbol.for('diva.dream.started')] ??= new Set()
  const launch = () => {
    const identity = ctx.get('sessionPersistence')?.identity
    if (!identity || started.has(identity)) return
    started.add(identity)
    ctx.effect?.(() => {
      const timer = setInterval(tick, DREAM_CHECK_INTERVAL_MS)
      timer.unref?.()
      return () => clearInterval(timer)
    }, 'autodream: periodic eligibility check')
    tick()
  }
  const ready = ctx.get('appReady')
  if (ready?.onReady) {
    const cancel = ready.onReady(launch)
    ctx.effect?.(() => cancel, 'autodream: application startup readiness')
  } else launch()
  return launch
}

export { DreamPromptError, listDreamPromptVersions }
