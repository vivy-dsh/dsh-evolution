/**
 * The Dream executor's only tool. A Dream refinement synthesizes frozen evidence into reviewable
 * candidates instead of working in a repository, so the Session is given this tool and skills, no
 * shell and no file tools (`dream-session.mjs` restricts the surface and registers this tool in the
 * Session scope). Every call is bound to the Session that owns the request: the frozen request is
 * resolved from the calling Session id, never from an argument a model can forge.
 */

import { countSignals } from './dream.mjs'

const COMMANDS = ['claim', 'evidence', 'baseline', 'plan', 'execute', 'status']
const DEFAULT_REFS = 80
const MAX_REFS = 80
const SNIPPET = 240
const DETAIL = 6000

const DESCRIPTION = `Read this Dream refinement's frozen source material and submit its plan. One tool for the whole run:
- claim: freeze the request; returns the snapshot size, not the material.
- evidence: with no session, lists the sessions (1-based index, ref counts); with session/offset/limit, returns
  that page of immutable refs; with ref, returns one event's full text. Read the sessions you can, and name every
  session you skip in the plan's deferred.
  A ref may be written three ways: the canonical event:<64 hex>, #<seq> inside a fact card (that card's
  session), or s<index>#<seq> anywhere. The seq number is a position, never part of an id: never write
  "event:<n>:<hex>" and never retype a digest from memory.
- baseline: the current persona revision, the harness-owned skill entries a plan may change, and the read-only
  catalog of every installed skill (a user-owned name can never be created or overwritten).
- plan: submits the plan object. A fact card's sessionId is optional — it is derived from the refs the card
  cites; a card whose refs come from one session is accepted even when the label was wrong. Coverage must be
  cited by a fact card, and a persona or skill candidate must carry its own refs drawn from coverage.
  The plan is immutable once accepted.  A plan with no candidates must account for every session in the
  snapshot (a fact card or a deferred entry) and settles the run as an analyzed no-op; a plan with candidates
  must be followed by execute, or the run keeps holding the only refinement slot until its deadline.
- execute: stages the planned candidates for a human to approve or reject in the panel. It never publishes.
- status: this run's phase and per-candidate state.
Report honestly when the material cannot support a candidate; an empty refinement is valid.`

/** Text a stored session event shows a reader, bounded to `limit` characters. */
function textOf(event, limit) {
  const data = event?.data ?? {}
  const content = data.message?.content ?? data.content
  const parts = Array.isArray(content) ? content : typeof content === 'string' ? [{ text: content }] : []
  const text = parts.map(part => typeof part?.text === 'string' ? part.text
    : part?.type === 'toolCall' ? `${part.name ?? 'tool'}(${JSON.stringify(part.arguments ?? {})})`
      : '').filter(Boolean).join('\n')
  const rendered = text || (typeof data.name === 'string' ? `${data.name}(${data.arguments ?? ''})` : '')
  const single = rendered.replace(/\s+/g, ' ').trim()
  return single.length > limit ? `${single.slice(0, limit)}…` : single
}

/** One immutable ref as the model sees it: its sequence, id, time, kind and the start of its text. */
function lineOf(fact) {
  const at = Number.isFinite(fact.event?.time) ? new Date(fact.event.time).toISOString() : 'unknown'
  return `seq=${fact.ref.seq} ${fact.ref.id} t=${at} ${fact.event?.type ?? 'event'} :: ${textOf(fact.event, SNIPPET)}`
}

/** The Session id this call runs in, which is the only Session `dream_refine` may act for. */
function sessionOf(execution) {
  const id = execution?.agent?.id ?? execution?.sessionId
  return typeof id === 'string' && id !== '' ? id : undefined
}

/** Bounded views of the journal's run record, so a tool result never echoes the plan or the material back in full. */
function runView(run, sessions) {
  return {
    runId: run?.id ?? null,
    phase: run?.phase ?? 'unknown',
    plan: run?.plan ? { factCards: run.plan.factCards.length, coverage: run.plan.coverage.length, candidates: run.plan.candidates.length } : null,
    candidates: (run?.candidates ?? []).map(candidate => ({ kind: candidate.kind, status: candidate.status, ...(candidate.error ? { error: candidate.error } : {}) })),
    ...(run?.planRepairs ? { repairedRefs: run.planRepairs } : {}),
    ...(sessions ? { sessions } : {}),
  }
}

/**
 * The `dream_refine` definition, registered in one Dream Session's own scope.
 * @param {object} dream - the Dream service this console owns.
 * @returns {object} the tool definition `tools.register()` accepts.
 */
export function dreamToolDefinition(dream) {
  /** Frozen material per request, kept in memory: re-reading 4 MB on every page would be the whole cost of a run. */
  const material = new Map()
  /** sessionId → request bound by `claim`, so a later call never has to trust an argument. */
  const bound = new Map()
  /** sessionId → how many refs this run actually paged through, reported with the plan as `refsRead`. */
  const read = new Map()
  /** Every call this tool served, refused ones included, reported to the run as `steps`. */
  let steps = 0
  const remember = (requestId, value) => {
    material.set(requestId, value)
    while (material.size > 1) material.delete(material.keys().next().value)
    return value
  }
  const readMaterial = async base => material.get(base.requestId) ?? remember(base.requestId, await dream.evidence(base))
  return {
    name: 'dream_refine',
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', enum: COMMANDS, description: 'The step to take; one of the commands the description lists.' },
        request: { type: 'string', description: 'Optional Dream request id, only to disambiguate; the Session must own it.' },
        session: { type: 'string', description: 'For evidence: the source session to page through.' },
        offset: { type: 'integer', minimum: 0, description: 'For evidence: the ref index to start at.' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_REFS, description: `For evidence: refs per page, ${DEFAULT_REFS} by default.` },
        ref: { type: 'string', description: 'For evidence: one ref id, to read that event in full.' },
        plan: { type: 'object', description: 'For plan: the plan object; see the skill for its shape.' },
      },
      required: ['command'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, execution) {
      const sessionId = sessionOf(execution)
      if (!sessionId) throw new Error('dream_refine only serves a Dream refinement Session')
      const requestId = args.request ?? bound.get(sessionId)
      // The run's cost is measured in calls, and only the caller knows how many it made: a refused plan
      // freezes nothing, so the count rides along with the next call that does land.
      steps += 1
      const base = { sessionId, ...(requestId ? { requestId } : {}), steps }
      const fail = message => { throw new Error(message) }
      if (args.command !== 'claim' && !requestId) fail('Call claim first: this run has no bound Dream request yet')
      switch (args.command) {
        case 'claim': {
          const claimed = await dream.claim(base)
          const snapshot = claimed.request?.snapshot
          if (claimed.request?.id) bound.set(sessionId, claimed.request.id)
          const sessions = (snapshot?.sessions ?? []).map((source, at) => ({ index: at + 1, sessionId: source.sessionId, upperBound: source.upperBound }))
          return {
            request: claimed.request?.id, mode: claimed.request?.mode, snapshotDigest: claimed.request?.snapshotDigest,
            refs: (snapshot?.refs ?? []).length, sessions,
            // Corrections, preferences and failures are the part that makes a refinement worth running.
            signals: countSignals(snapshot?.refs ?? []),
            run: runView(claimed.run), next: 'Call evidence with one session at a time, then plan.',
          }
        }
        case 'evidence': {
          const snapshot = await readMaterial(base)
          const sessions = snapshot.sessions ?? []
          if (args.ref) {
            const fact = sessions.flatMap(source => source.facts ?? []).find(item => item.ref?.id === args.ref)
            if (!fact) fail(`Unknown ref: ${args.ref}`)
            return { ref: fact.ref.id, session: fact.ref.sessionId, seq: fact.ref.seq, type: fact.event?.type, text: textOf(fact.event, DETAIL), ...(fact.sourceCall ? { call: textOf(fact.sourceCall, DETAIL) } : {}) }
          }
          if (!args.session) return { sessions: sessions.map((source, at) => ({ index: at + 1, sessionId: source.sessionId, refs: (source.facts ?? []).length, upperBound: source.upperBound })) }
          const source = sessions.find(item => item.sessionId === args.session)
          if (!source) fail(`Unknown session: ${args.session}`)
          const facts = source.facts ?? []
          const offset = args.offset ?? 0, limit = Math.min(args.limit ?? DEFAULT_REFS, MAX_REFS)
          const page = facts.slice(offset, offset + limit)
          read.set(source.sessionId, Math.max(read.get(source.sessionId) ?? 0, offset + page.length))
          return {
            session: source.sessionId, total: facts.length, offset, limit,
            refs: page.map(lineOf),
            next: offset + page.length < facts.length ? { session: source.sessionId, offset: offset + page.length } : null,
            ...(offset === 0 ? { firstRef: facts[0]?.ref.id ?? null, note: `Cite these as "#<seq>" inside this session's fact card or "s${sessions.findIndex(item => item.sessionId === source.sessionId) + 1}#<seq>" anywhere; the canonical "event:" + 64 hex also works.` } : {}),
          }
        }
        case 'baseline': {
          const value = await dream.baseline(base)
          // The harness owner reports a publication list; older/other owners wrap it.
          const listed = Array.isArray(value?.skills) ? value.skills : Object.values(value?.skills?.skills ?? value?.skills?.entries ?? {}).flat()
          return {
            persona: value?.persona ? {
              revision: value.persona.revision ?? value.persona.baseRevision ?? null,
              digest: value.persona.digest ?? value.persona.liveDigest ?? null,
              // Persona candidates must cite this exact draft digest, so it may not be dropped.
              draftDigest: value.persona.draftDigest ?? null,
            } : null,
            skills: listed.map(skill => ({ id: skill?.id ?? skill?.skillId ?? null, digest: skill?.digest ?? skill?.bundleDigest ?? null, provider: skill?.provider ?? null })),
            // Installed skills a plan can neither create over nor patch; read-only, id and one line each.
            catalog: (Array.isArray(value?.catalog) ? value.catalog : []).map(skill => ({ id: skill.id, owner: skill.owner ?? 'user', description: skill.description ?? '' })),
          }
        }
        case 'plan': {
          if (!args.plan || typeof args.plan !== 'object') fail('plan needs the plan object')
          const readRefs = [...read.values()].reduce((total, count) => total + count, 0)
          const planned = await dream.plan({ ...base, plan: args.plan, readRefs })
          const view = runView(planned), candidates = view.plan?.candidates ?? 0
          // A zero-candidate plan is already settled; anything else still needs execute to reach the panel.
          return { ...view, next: candidates
            ? `Call execute to hand ${candidates} staged candidate(s) to the human panel; until you do this run keeps holding the refinement slot and is recorded as blocked at its deadline.`
            : 'No candidates: the run is settled here, nothing to stage and no execute needed.' }
        }
        case 'execute': {
          const executed = await dream.execute(base)
          return { ...runView(executed), note: 'Candidates wait for a human decision in the panel; nothing is published here.' }
        }
        case 'status': {
          const current = await dream.status()
          const owned = base.requestId ?? (current?.requests ?? []).find(item => item.agentSessionId === sessionId)?.id
          const run = (current?.runs ?? []).find(item => item.requestId === owned) ?? null
          return runView(run)
        }
        default:
          return fail(`Unknown command: ${String(args.command)}`)
      }
    },
  }
}
