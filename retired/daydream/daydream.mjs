/**
 * Daydream: a short, tool-less skill review window.
 *
 * After enough signal accumulates in one session (tool calls or user turns) this runs one isolated
 * structured completion — no Session, no tools, no workspace — and at most produces one small skill
 * candidate for the human panel. A no-op costs exactly one call; only a hit pays for the second one,
 * which asks for the patch against the target skill's current body.
 *
 * Two boundaries shape it:
 * - It never touches memory: `memory_card_*` stays with the ActMem tools and the session model.
 * - It never publishes: `freeze()` records the exact entry digest the owner will be asked to stage, and
 *   `authorize()` re-checks that digest when the harness asks whether this request may stage.
 * @module dsh-evolution/daydream
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveSubject } from '../../_shared/subject.mjs'
import { callComponent } from '../../_shared/ipc.mjs'
import { assetDigest, DreamJournal } from './dream.mjs'

export const DAYDREAM_DEFAULTS = Object.freeze({
  enabled: true,
  /** Signal needed before a window opens: tool calls *or* user turns inside it. */
  minToolCalls: 10,
  minTurns: 3,
  /** Wall-clock floor between two windows in the same session. */
  throttleMs: 90_000,
  /** Let recap (which also listens on turn/end) run first instead of racing it. */
  delayMs: 20_000,
  dailyWindows: 60,
  maxCandidatesPerSkill: 3,
  maxInputBytes: 32_000,
  maxOutputTokens: 1_500,
})
/** No-op windows double the throttle up to this, so a quiet chat does not keep opening meetings. */
export const DAYDREAM_THROTTLE_CAP_MS = 10 * 60 * 1000
/** Quiet windows in a row before the throttle doubles. */
const QUIET_STREAK = 5
const WINDOW_KEEP = 200
const INTERNAL = /^(?:worker-|orchestrator-|dream-|eval-|daydream-)/
const SKILL_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const textOf = content => (Array.isArray(content) ? content : [])
  .filter(block => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
  .map(block => block.text).join('\n').trim()
const clip = (text, limit) => {
  const single = String(text ?? '').replace(/\s+/g, ' ').trim()
  return single.length > limit ? `${single.slice(0, limit)}…` : single
}
const dayKey = ms => new Date(ms).toISOString().slice(0, 10)

/** The daydream journal: a separate file from AutoDream's, so 90-second writes never rewrite its 35 MB. */
export class DaydreamJournal extends DreamJournal {
  constructor(home, subjectId) { super(home, subjectId, 'daydream') }
  /** @returns {object} the empty manifest. */
  empty() { return { version: 1, config: { ...DAYDREAM_DEFAULTS }, sessions: {}, windows: [], frozen: [] } }
  async read() {
    try {
      const value = JSON.parse(await readFile(this.file, 'utf8'))
      if (value.version !== 1) throw Object.assign(new Error('Unsupported Daydream manifest version'), { code: 'DAYDREAM_VERSION' })
      return { ...this.empty(), ...value }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return this.empty()
    }
  }
}

/**
 * The material one window may read: everything after `sinceTurn`, minus what must never leave the
 * session (injected runtime context, reasoning). Tool *calls* are kept by name and outcome; tool
 * *results* only by their first line, because the body is where paths and credentials live.
 * @param {object} session - the live session.
 * @param {{sinceTurn?: number, maxBytes?: number}} options - the turn floor and the size cap.
 * @returns {{cells: object[], refs: object[], tools: number, lastTurn: number}} the window.
 */
export function windowCells(session, { sinceTurn = -1, maxBytes = DAYDREAM_DEFAULTS.maxInputBytes } = {}) {
  const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : []
  const sessionId = String(session?.id ?? '')
  const cells = [], refs = []
  let turn = 0, tools = 0
  const push = (kind, text, extra = {}) => {
    const body = clip(text, kind === 'tool' ? 300 : kind === 'result' ? 200 : 3_000)
    if (!body) return
    const ref = { id: `event:${hash({ type: extra.type, data: extra.data })}`, sessionId, seq: extra.seq, time: extra.time }
    if (!refs.some(item => item.id === ref.id)) refs.push(ref)
    cells.push({ kind, text: body, refId: ref.id, ...(extra.failure ? { failure: true } : {}) })
  }
  for (const event of events) {
    if (!event || typeof event.seq !== 'number') continue
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      turn = Number(event.data?.turn ?? turn)
      continue
    }
    if (turn <= sinceTurn) continue
    const extra = { type: event.type, data: event.data, seq: event.seq, time: Number(event.time ?? 0) }
    if (event.type === 'user/message') {
      if (event.data?.source?.kind !== 'user') continue
      push('user', textOf(event.data?.content), extra)
    } else if (event.type === 'assistant/message') {
      push('assistant', textOf(event.data?.message?.content), extra)
    } else if (event.type === 'tool/call') {
      tools += 1
      push('tool', `${event.data?.name ?? 'tool'} ${clip(event.data?.arguments, 120)}`, extra)
    } else if (event.type === 'tool/result') {
      const failure = event.data?.isError === true || /^\s*(?:error|failed|exception)\b/i.test(String(event.data?.message?.content?.[0]?.text ?? ''))
      push('result', textOf(event.data?.message?.content) || String(event.data?.message?.content ?? ''), { ...extra, failure })
    }
  }
  // Drop from the oldest end until the window fits: the newest turns are the ones worth reviewing.
  let bytes = cells.reduce((total, cell) => total + Buffer.byteLength(cell.text, 'utf8'), 0)
  while (bytes > maxBytes && cells.length > 1) {
    const dropped = cells.shift()
    bytes -= Buffer.byteLength(dropped.text, 'utf8')
  }
  const kept = new Set(cells.map(cell => cell.refId))
  return { cells, refs: refs.filter(ref => kept.has(ref.id)), tools, lastTurn: turn }
}

/** The session's routed provider/model, when it has one. */
function targetOf(session) {
  const header = typeof session?.requestHeader === 'function' ? session.requestHeader() : undefined
  const config = header?.config
  if (typeof config?.provider !== 'string' || typeof config?.model !== 'string') return undefined
  return { provider: config.provider, model: config.model }
}

/** Strict JSON: one object, no unknown keys, fenced input tolerated. */
export function strictObject(text, allowed) {
  const raw = String(text ?? '').replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '')
  let value
  try { value = JSON.parse(raw) } catch { throw new Error('daydream: the model did not return JSON') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('daydream: the answer must be one object')
  const unknown = Object.keys(value).filter(key => !allowed.includes(key))
  if (unknown.length) throw new Error(`daydream: unknown field(s) ${unknown.join(', ')}`)
  return value
}

const VERDICT_PROMPT = `You review the tail of one coding session and decide whether a SKILL should change.
Rules:
- Prefer patching a skill this installation already owns (catalog owner "harness"); a user-owned name can never be created or overwritten.
- A new skill must describe a CLASS of work, not one incident. A one-off fix is not a skill.
- The same lesson seen twice is ONE rule. Do not restate it.
- Nothing worth persisting is a normal outcome. Do not invent a change.
- Cite only references that appear in the material, verbatim.
Answer with one JSON object and nothing else:
{"shouldChange":true|false,"skillId":"lower-kebab-id"|null,"mode":"patch"|"new"|null,"reason":"one sentence","refs":["event:<64 hex>"]}`

const PATCH_PROMPT = `You write the complete new body of one skill, given its current body and the session material that justifies the change.
Rules:
- Keep what still holds; fix the sentence that was wrong or missing. Do not append a changelog.
- The body is a SKILL.md body: a short title, then actionable rules. No frontmatter.
- Keep it small. Prose that does not change behavior is noise.
Answer with one JSON object and nothing else:
{"entry":{"content":"# ...","description":"one line"},"summary":"why this change is justified"}`

const renderCells = cells => cells.map(cell => `${cell.kind}${cell.failure ? ' (failed)' : ''} [${cell.refId.slice(0, 14)}…]: ${cell.text}`).join('\n')
const renderCatalog = catalog => catalog.map(skill => `- ${skill.id} (${skill.owner})${skill.description ? `: ${clip(skill.description, 100)}` : ''}`).join('\n') || '- (no skills installed)'

/**
 * Collect one completion into text, usage and finish reason.
 * @returns {Promise<{text: string, usage?: object, finish?: object}>} the answer.
 */
async function ask(ctx, request) {
  // `ctx.get` reads a service without making it a hard dependency: the console must keep starting
  // when the model runtime is absent, and a window then fails with a reason the panel can show.
  const runtime = typeof ctx?.get === 'function' ? ctx.get('llm') : ctx?.llm
  if (!runtime || typeof runtime.stream !== 'function') {
    throw Object.assign(new Error('daydream: no model service is available'), { code: 'DAYDREAM_NO_LLM' })
  }
  let text = '', authoritative, usage, finish
  for await (const chunk of runtime.stream({ ...request, ...(request?.signal ? { signal: request.signal } : {}) })) {
    if (chunk === null || typeof chunk !== 'object') continue
    if (chunk.type === 'text-delta') text += chunk.text
    else if (chunk.type === 'block-end' && chunk.block?.type === 'text') authoritative = chunk.block.text
    else if (chunk.type === 'usage') usage = chunk.usage
    else if (chunk.type === 'finish') finish = chunk.reason
  }
  if (finish?.kind === 'error') throw new Error(`daydream: model call failed: ${finish.failure?.message ?? 'unknown'}`)
  return { text: typeof authoritative === 'string' ? authoritative : text, usage, finish }
}

/**
 * The service a window drives: read a session's tail, ask twice at most, freeze what it wants to stage.
 * @param {{home: string, ctx: object, env?: object, now?: Function, fetchImpl?: Function, owner?: Function, ask?: Function, catalog?: Function}} options - the wiring.
 */
export function createDaydreamService({ home, ctx, env = process.env, now = () => Date.now(), fetchImpl = fetch, owner = (name, path, body) => callComponent({ home, name, path, body }), ask: askImpl = request => ask(ctx, request), catalog: catalogImpl }) {
  let journal, subjectId, configCache
  /** The live settings. The scheduler reads this per event, so `/daydream/config` is not decorative. */
  const settings = () => configCache ?? DAYDREAM_DEFAULTS
  const ready = async () => {
    subjectId ??= await resolveSubject({ env, webServer: ctx.webServer, fetchImpl })
    journal ??= new DaydreamJournal(home, subjectId)
    configCache ??= (await journal.read()).config
    return journal
  }
  let catalogCache = { at: 0, value: [] }
  /** Installed skills with their owner, refreshed at most once a minute. */
  async function catalog() {
    if (catalogImpl) return catalogImpl()
    if (now() - catalogCache.at < 60_000) return catalogCache.value
    let published = []
    try { published = await owner('harness', '/status', {}) } catch { published = [] }
    const owned = new Set((Array.isArray(published) ? published : []).map(row => row?.skillId).filter(Boolean))
    const { readdir } = await import('node:fs/promises')
    let names = []
    try { names = await readdir(join(home, 'skills'), { withFileTypes: true }) } catch { names = [] }
    const entries = []
    for (const entry of names.slice(0, 200)) {
      if (!entry.isDirectory()) continue
      let description = ''
      try {
        const text = await readFile(join(home, 'skills', entry.name, 'SKILL.md'), 'utf8')
        const line = /^description:\s*(.+)$/m.exec(text)
        description = (line?.[1] ?? '').trim().replace(/^["']|["']$/g, '').slice(0, 120)
      } catch { continue }
      entries.push({ id: entry.name, description, owner: owned.has(entry.name) ? 'harness' : 'user' })
    }
    catalogCache = { at: now(), value: entries }
    return entries
  }
  /** The current body of a harness-owned skill, or undefined when it is not on disk. */
  async function bodyOf(skillId) {
    try { return await readFile(join(home, 'skills', skillId, 'SKILL.md'), 'utf8') } catch { return undefined }
  }
  // The skill owner re-computes this on staging; a different algorithm would refuse every candidate.
  const entryDigest = entry => assetDigest(entry)

  /**
   * One window. Preconditions are the caller's; this only decides, and only ever stages a candidate.
   * @param {object} session - the live session.
   * @param {{sinceTurn: number}} options - the turn floor for the material.
   * @returns {Promise<object>} the window record.
   */
  async function runWindow(session, { sinceTurn = -1, signal } = {}) {
    const started = now(), sessionId = String(session?.id ?? '')
    const target = targetOf(session)
    if (!target) return { verdict: 'skipped', reason: 'no routed provider/model' }
    const journalHandle = await ready(), manifest = await journalHandle.read()
    if (!manifest.config.enabled) return { verdict: 'skipped', reason: 'disabled' }
    const today = dayKey(now())
    if ((manifest.windows ?? []).filter(item => dayKey(Date.parse(item.at)) === today).length >= manifest.config.dailyWindows) {
      return { verdict: 'skipped', reason: 'daily window cap reached' }
    }
    const window = windowCells(session, { sinceTurn, maxBytes: manifest.config.maxInputBytes })
    if (!window.cells.length) return { verdict: 'skipped', reason: 'no material' }
    const skills = await catalog()
    const messages = base => [{ role: 'user', content: [{ type: 'text', text: base }] }]
    const call = base => askImpl({ provider: target.provider, model: target.model, messages: messages(base), maxTokens: manifest.config.maxOutputTokens, sessionId, ...(signal ? { signal } : {}) })
    const record = { id: `daydream_${randomUUID()}`, at: new Date(started).toISOString(), sessionId, turns: [sinceTurn, window.lastTurn], verdict: 'noop', calls: 1, refs: window.refs.length, skillId: null, candidateId: null }
    let usage = { input: 0, output: 0 }
    const verdictAnswer = await call([
      VERDICT_PROMPT, '', 'Catalog:', renderCatalog(skills), '', 'Material:', renderCells(window.cells),
    ].join('\n'))
    if (verdictAnswer.usage) usage = { input: Number(verdictAnswer.usage.inputTokens ?? 0), output: Number(verdictAnswer.usage.outputTokens ?? 0) }
    const verdict = strictObject(verdictAnswer.text, ['shouldChange', 'skillId', 'mode', 'reason', 'refs'])
    if (verdict.shouldChange !== true) return { ...record, reason: clip(verdict.reason ?? 'nothing worth persisting', 200), usage, ms: now() - started }
    if (typeof verdict.skillId !== 'string' || !SKILL_ID.test(verdict.skillId)) throw new Error('daydream: skillId must be a lower-kebab id')
    if (!['patch', 'new'].includes(verdict.mode)) throw new Error('daydream: mode must be patch or new')
    if (!Array.isArray(verdict.refs) || !verdict.refs.length) throw new Error('daydream: a change must cite the refs it read')
    const allowed = new Set(window.refs.map(ref => ref.id))
    const cited = [...new Set(verdict.refs)]
    if (cited.some(id => !allowed.has(id))) throw new Error('daydream: cited a ref that is not in this window')
    const installed = skills.find(skill => skill.id === verdict.skillId)
    if (verdict.mode === 'new' && installed) throw new Error(`daydream: ${verdict.skillId} already exists`)
    if (verdict.mode === 'patch' && installed?.owner !== 'harness') throw new Error(`daydream: ${verdict.skillId} is not a skill this installation owns`)
    const body = verdict.mode === 'patch' ? await bodyOf(verdict.skillId) : undefined
    if (verdict.mode === 'patch' && body === undefined) throw new Error(`daydream: no body on disk for ${verdict.skillId}`)
    const patchAnswer = await call([
      PATCH_PROMPT, '', verdict.mode === 'patch' ? `Current body of ${verdict.skillId}:\n${clip(body, 20_000)}` : `New skill: ${verdict.skillId}`,
      '', 'Material:', renderCells(window.cells), '', `Why: ${clip(verdict.reason, 300)}`,
    ].join('\n'))
    if (patchAnswer.usage) usage = { input: usage.input + Number(patchAnswer.usage.inputTokens ?? 0), output: usage.output + Number(patchAnswer.usage.outputTokens ?? 0) }
    const patch = strictObject(patchAnswer.text, ['entry', 'summary'])
    const content = patch.entry?.content
    if (typeof content !== 'string' || !content.trim()) throw new Error('daydream: entry.content must be a non-empty string')
    if (Buffer.byteLength(content, 'utf8') > 32_768) throw new Error('daydream: entry.content is larger than 32 KB')
    const entry = { content, ...(typeof patch.entry.description === 'string' && patch.entry.description.trim() ? { description: clip(patch.entry.description, 200) } : {}) }
    const digest = entryDigest(entry)
    // One skill may collect a few small steps a day, never a flood; the same step twice is not a step.
    const requestedAt = started
    const recent = manifest.windows.filter(item => item.skillId === verdict.skillId && requestedAt - Date.parse(item.at) < 86_400_000)
    if (recent.length >= manifest.config.maxCandidatesPerSkill) return { ...record, verdict: 'refused', skillId: verdict.skillId, reason: 'too many candidates for this skill today', calls: 2, usage, ms: now() - started }
    if (manifest.windows.some(item => item.skillId === verdict.skillId && item.entryDigest === digest && requestedAt - Date.parse(item.at) < 86_400_000)) {
      return { ...record, verdict: 'refused', skillId: verdict.skillId, reason: 'identical candidate already produced today', calls: 2, usage, ms: now() - started }
    }
    const requestId = record.id
    const refs = cited
    const expectedDigest = verdict.mode === 'patch' ? await liveDigest(verdict.skillId) : null
    await journalHandle.update(current => {
      current.frozen = [...(current.frozen ?? []), { requestId, skillId: verdict.skillId, entryDigest: digest, expectedDigest, refs, subjectId, at: record.at, used: false }].slice(-WINDOW_KEEP)
      return null
    })
    const staged = await owner('harness', '/candidates', {
      skillId: verdict.skillId, entry, expectedDigest, refs, subjectId, requestId,
      idempotencyKey: `daydream:${sessionId}:${verdict.skillId}:${digest}`,
      evidenceRefs: window.refs.filter(ref => cited.includes(ref.id)),
    })
    return {
      ...record, verdict: 'staged', skillId: verdict.skillId, calls: 2, usage, ms: now() - started,
      candidateId: staged?.candidateId ?? null, entryDigest: digest,
    }
  }
  /** The digest the owner currently holds for a skill, so a patch is staged against the version it read. */
  async function liveDigest(skillId) {
    try {
      const published = await owner('harness', '/status', {})
      const row = (Array.isArray(published) ? published : []).find(item => item?.skillId === skillId)
      return typeof row?.bundleDigest === 'string' ? row.bundleDigest : null
    } catch { return null }
  }
  /**
   * May this request stage this candidate? The harness owner asks here on every call, so the request id
   * it was given is the only thing that proves the entry was decided by this window.
   * @returns {Promise<{authorized: true, requestId: string}>} the authorization.
   */
  async function authorize({ requestId, subjectId: requested, skillId, entryDigest: digest, expectedDigest, evidenceRefs, scope } = {}) {
    await ready()
    if (scope !== 'skill:stage') throw Object.assign(new Error('daydream: only staging is authorized here'), { code: 'DAYDREAM_SCOPE' })
    const manifest = await journal.read()
    const frozen = (manifest.frozen ?? []).find(item => item.requestId === requestId)
    if (!frozen) throw Object.assign(new Error('No daydream request owns this call'), { code: 'DAYDREAM_REQUEST' })
    if (frozen.used) throw Object.assign(new Error('Daydream request already used'), { code: 'DAYDREAM_USED' })
    if (requested && requested !== frozen.subjectId) throw Object.assign(new Error('Daydream subject mismatch'), { code: 'DAYDREAM_SUBJECT' })
    if (skillId !== frozen.skillId || digest !== frozen.entryDigest) throw Object.assign(new Error('Daydream candidate digest does not match the frozen entry'), { code: 'DAYDREAM_DIGEST' })
    if ((expectedDigest ?? null) !== (frozen.expectedDigest ?? null)) throw Object.assign(new Error('Daydream baseline does not match'), { code: 'DAYDREAM_BASELINE' })
    const cited = Array.isArray(evidenceRefs) ? evidenceRefs.map(ref => ref?.id).filter(Boolean).sort() : []
    if (cited.join('|') !== [...frozen.refs].sort().join('|')) throw Object.assign(new Error('Daydream evidence does not match the frozen refs'), { code: 'DAYDREAM_EVIDENCE' })
    await journal.update(current => {
      const item = (current.frozen ?? []).find(entry => entry.requestId === requestId)
      if (item) item.used = true
      return null
    })
    return { authorized: true, requestId }
  }
  /** Persist one window; the caller owns the decision about whether it ran. */
  async function record(sessionId, window, counters = {}) {
    await ready()
    return journal.update(current => {
      const sessions = current.sessions ?? {}
      const prior = sessions[sessionId] ?? {}
      const quiet = prior.quietStreak ?? 0
      sessions[sessionId] = {
        ...prior,
        ...(Number.isInteger(counters.lastTurn) ? { lastTurn: counters.lastTurn } : {}),
        lastAt: new Date(now()).toISOString(),
        quietStreak: window.verdict === 'noop' ? Math.min(quiet + 1, 99) : 0,
        windows: (prior.windows ?? 0) + 1,
      }
      current.sessions = sessions
      current.windows = [...(current.windows ?? []), window].slice(-WINDOW_KEEP)
      return null
    })
  }
  /** The panel-free status surface: config, today's count, and the last windows. */
  async function status() {
    await ready()
    const manifest = await journal.read()
    const today = dayKey(now())
    const windows = manifest.windows ?? []
    return {
      ok: true, subjectId, config: manifest.config,
      today: windows.filter(item => dayKey(Date.parse(item.at)) === today).length,
      sessions: Object.keys(manifest.sessions ?? {}).length,
      windows: windows.slice(-20),
    }
  }
  /** Whitelisted settings, validated the same way AutoDream's are. */
  async function config(patch) {
    await ready()
    return journal.update(current => {
      for (const [key, value] of Object.entries(patch ?? {})) {
        if (!(key in DAYDREAM_DEFAULTS)) throw Object.assign(new Error(`Unknown Daydream setting ${key}`), { code: 'DAYDREAM_SETTING' })
        if (key === 'enabled' ? typeof value !== 'boolean' : !Number.isInteger(value) || value < 1) throw Object.assign(new Error(`Invalid Daydream setting ${key}`), { code: 'DAYDREAM_SETTING' })
        current.config[key] = value
      }
      configCache = current.config
      return { ok: true, config: current.config }
    })
  }
  return { catalog, runWindow, authorize, record, status, config, bodyOf, settings }
}

/**
 * Drive the window from session events. One effect owns the listener and every timer, so a plugin reload
 * takes them down together and a reloaded window is recorded as failed rather than silently dropped.
 * @param {object} ctx - the plugin context.
 * @param {object} dream - the Daydream service.
 * @returns {Function} the effect disposer factory, so a test can drive it without a real host.
 */
export function startDaydreamSchedule(ctx, dream) {
  return ctx.effect?.(() => {
    const timers = new Map(), inflight = new Map(), counters = new Map()
    let stopped = false
    const readCounter = sessionId => {
      if (!counters.has(sessionId)) counters.set(sessionId, { turns: 0, tools: 0, lastAt: 0, quiet: 0, seeded: false })
      return counters.get(sessionId)
    }
    const cancel = ctx.on?.('session/event', (session, event) => {
      const sessionId = String(session?.id ?? '')
      if (!sessionId || INTERNAL.test(sessionId)) return
      if (event?.type === 'tool/call') { readCounter(sessionId).tools += 1; return }
      if (event?.type === 'user/message') {
        // A person typing outranks a scheduled review: drop the pending timer and abort any running call.
        const pending = timers.get(sessionId)
        if (pending) { clearTimeout(pending); timers.delete(sessionId) }
        const running = inflight.get(sessionId)
        if (running) { running.abort(); inflight.delete(sessionId) }
        const counter = readCounter(sessionId)
        // The person started a new turn: tools restart per turn, but user turns accumulate across turns
        // until a window actually runs. Otherwise `minTurns` can never be reached (it was always 1).
        counter.tools = 0
        return
      }
      if (event?.type !== 'turn/end') return
      const counter = readCounter(sessionId)
      counter.turns += 1
      counter.lastTurn = Number(event.data?.turn ?? counter.lastTurn ?? -1)
      if (!counter.seeded) { counter.seeded = true; counter.lastAt = Date.now(); counter.turns = 0; counter.tools = 0; return }
      const settings = dream.settings?.() ?? DAYDREAM_DEFAULTS
      const throttle = Math.min(settings.throttleMs * 2 ** Math.min(counter.quiet, 4), DAYDREAM_THROTTLE_CAP_MS)
      if (counter.tools < settings.minToolCalls && counter.turns < settings.minTurns) return
      if (Date.now() - counter.lastAt < throttle || inflight.has(sessionId) || stopped) return
      const timer = setTimeout(() => {
        timers.delete(sessionId)
        if (stopped || inflight.has(sessionId)) return
        const controller = new AbortController()
        inflight.set(sessionId, controller)
        const started = counter.lastAt = Date.now()
        const sinceTurn = counter.reviewedTurn ?? -1
        void dream.runWindow(session, { sinceTurn, signal: controller.signal })
          .then(async window => {
            if (Number.isInteger(window.turns?.[1])) counter.reviewedTurn = window.turns[1]
            await dream.record(sessionId, window, { lastTurn: counter.reviewedTurn })
            if (window.verdict === 'noop') counter.quiet += 1; else counter.quiet = 0
            counter.turns = 0; counter.tools = 0
            ctx.logger?.debug?.(`[daydream] ${window.verdict} in ${Date.now() - started}ms`)
          })
          .catch(async error => {
            const reason = clip(error?.message ?? String(error), 200)
            ctx.logger?.warn?.(`[daydream] window failed: ${reason}`)
            // A failed window is still a window: the panel reads the journal, so an unrecorded failure
            // looks exactly like a feature that never ran.
            try {
              await dream.record(sessionId, {
                id: `daydream_${randomUUID()}`, at: new Date().toISOString(), sessionId,
                turns: [sinceTurn, counter.lastTurn ?? -1], verdict: 'failed', calls: 0, refs: 0,
                skillId: null, candidateId: null, reason,
              }, { lastTurn: counter.reviewedTurn })
            } catch (recordError) {
              ctx.logger?.warn?.(`[daydream] failed window was not recorded: ${recordError?.message ?? recordError}`)
            }
            counter.turns = 0; counter.tools = 0
          })
          .finally(() => { inflight.delete(sessionId) })
      }, settings.delayMs)
      timers.set(sessionId, timer)
    })
    return () => {
      stopped = true
      cancel?.()
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
      for (const controller of inflight.values()) controller.abort()
      inflight.clear()
    }
  }, 'daydream: per-session skill review') ?? (() => {})
}
