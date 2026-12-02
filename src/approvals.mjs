/**
 * One read-only view over the three owners that stage candidates for a human.
 *
 * Evolution owns no candidate: skills belong to the harness skill owner, personas to Laputa, memory
 * pins to ActMem. This module only asks each owner for its pending list and folds the answers into one
 * shape the panel and the session view can render. Writing stays where it always was — the approval
 * buttons call each owner's own route, digest and all.
 * @module dsh-evolution/approvals
 */

/** A candidate older than this is marked stale in the list; it is never hidden or deleted. */
export const STALE_AFTER_DAYS = 30
const DAY_MS = 86_400_000

/** Which half produced this candidate, read off the request id it was frozen under. */
export function sourceOf(requestId) {
  if (typeof requestId !== 'string' || !requestId) return 'manual'
  if (requestId.startsWith('daydream_')) return 'daydream'
  if (requestId.startsWith('dream_')) return 'autodream'
  return 'manual'
}

const ageOf = (at, now) => (typeof at === 'string' && Number.isFinite(Date.parse(at)) ? Math.max(0, now - Date.parse(at)) : 0)

/** Added/removed line counts across a bundle pair, so the card can show a size without the body. */
export function lineDelta(bundle, baseline) {
  const lines = files => new Set((Array.isArray(files) ? files : []).flatMap(file => String(file?.content ?? '').split('\n').map(line => line.trimEnd())))
  const next = lines(bundle), before = lines(baseline)
  let added = 0, removed = 0
  for (const line of next) if (!before.has(line)) added += 1
  for (const line of before) if (!next.has(line)) removed += 1
  return { added, removed }
}

function evidenceOf(refs) {
  const list = Array.isArray(refs) ? refs : []
  const sessions = [...new Set(list.map(ref => ref?.sessionId).filter(value => typeof value === 'string' && value))]
  return { total: list.length, sessions: sessions.length, sessionIds: sessions }
}

/** Skill candidates, as the harness owner stages them. */
export function skillApprovals(pending, now = Date.now()) {
  return (Array.isArray(pending) ? pending : []).map(item => {
    const evidence = evidenceOf(item?.evidenceRefs)
    return {
      id: `skill:${item?.candidateId}`,
      ownerId: item?.candidateId ?? null,
      kind: 'skill',
      source: sourceOf(item?.requestId),
      target: String(item?.skillId ?? ''),
      summary: item?.description || '技能改动',
      diff: { files: Array.isArray(item?.files) ? item.files : [], ...lineDelta(item?.bundle, item?.baselineBundle) },
      evidence,
      digest: item?.bundleDigest ?? null,
      requestId: item?.requestId ?? null,
      stagedAt: item?.stagedAt ?? null,
      stale: ageOf(item?.stagedAt, now) >= STALE_AFTER_DAYS * DAY_MS,
      status: 'pending',
      supersededBy: null,
    }
  })
}

/** Persona proposals, as Laputa lists them. */
export function personaApprovals(list, now = Date.now()) {
  return (Array.isArray(list) ? list : []).filter(item => item?.status === 'pending').map(item => ({
    id: `persona:${item?.candidateId}`,
    ownerId: item?.candidateId ?? null,
    kind: 'persona',
    source: sourceOf(item?.requestId),
    target: String(item?.personaId ?? '人格'),
    summary: String(item?.summary ?? '人格提案'),
    diff: { files: ['IDENTITY', 'RELATIONSHIP', 'DREAM', 'DARK'], added: 0, removed: 0 },
    // Laputa stores evidence ids only, so a session cannot be derived from them; it stays global.
    evidence: { total: Array.isArray(item?.evidenceIds) ? item.evidenceIds.length : 0, sessions: 0, sessionIds: [] },
    digest: item?.candidateDigest ?? null,
    requestId: item?.requestId ?? null,
    stagedAt: item?.proposedAt ?? item?.stagedAt ?? null,
    stale: ageOf(item?.proposedAt ?? item?.stagedAt, now) >= STALE_AFTER_DAYS * DAY_MS,
    status: 'pending',
    supersededBy: null,
  }))
}

/** Memory pin proposals, as the memory service lists them. */
export function memoryApprovals(list, now = Date.now()) {
  const proposals = Array.isArray(list) ? list : list?.proposals ?? []
  return proposals.filter(item => (item?.status ?? 'pending') === 'pending').map(item => {
    const anchor = String(item?.provenance?.externalId ?? item?.sessionId ?? '')
    const sessionId = /^session:(.+)$/.exec(anchor)?.[1] ?? null
    return {
      id: `memory:${item?.id ?? item?.recordId}`,
      ownerId: item?.id ?? null,
      kind: 'memory',
      source: 'model',
      target: String(item?.recordId ?? '记忆条目'),
      summary: String(item?.reason ?? '常驻提案'),
      diff: null,
      evidence: { total: sessionId ? 1 : 0, sessions: sessionId ? 1 : 0, sessionIds: sessionId ? [sessionId] : [] },
      digest: item?.digest ?? item?.recordId ?? null,
      requestId: null,
      stagedAt: item?.proposedAt ?? null,
      stale: item?.stale === true || ageOf(item?.proposedAt, now) >= STALE_AFTER_DAYS * DAY_MS,
      status: 'pending',
      supersededBy: null,
    }
  })
}

/**
 * Mark the older of two pending candidates for the same target. Nothing is written: the owners have no
 * supersede state, and the baseline check already refuses a stale approval at publish time.
 */
export function markSuperseded(items) {
  const byTarget = new Map()
  for (const item of items) {
    const key = `${item.kind}:${item.target}`
    const prior = byTarget.get(key)
    if (!prior || String(item.stagedAt ?? '').localeCompare(String(prior.stagedAt ?? '')) > 0) byTarget.set(key, item)
  }
  return items.map(item => {
    const newest = byTarget.get(`${item.kind}:${item.target}`)
    return newest && newest.id !== item.id ? { ...item, supersededBy: newest.id } : item
  })
}

/** Filter one scope. Personas are global only: their evidence carries no session. */
export function filterScope(items, { sessionId } = {}) {
  if (!sessionId) return items
  return items.filter(item => item.kind !== 'persona' && item.evidence.sessionIds.includes(sessionId))
}

/**
 * Ask all three owners and fold their answers. A failed owner degrades to `partial` instead of failing
 * the page: the same rule the rest of Evolution follows.
 * @param {{call: Function, sessionId?: string, now?: Function, timeoutMs?: number}} options - the wiring.
 * @returns {Promise<object>} the unified list.
 */
export async function collectApprovals({ call, sessionId, now = () => Date.now(), timeoutMs = 2_000 } = {}) {
  const bounded = promise => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('owner timed out')), timeoutMs).unref?.()),
  ])
  const results = await Promise.allSettled([
    bounded(call('harness', '/pending', {})),
    bounded(call('laputa', '/candidates', {})),
    bounded(call('memory', '/actmem/proposals')),
  ])
  const [skills, personas, memories] = results
  const failed = []
  if (skills.status === 'rejected') failed.push('harness')
  if (personas.status === 'rejected') failed.push('laputa')
  if (memories.status === 'rejected') failed.push('memory')
  const at = now()
  const merged = markSuperseded([
    ...(skills.status === 'fulfilled' ? skillApprovals(skills.value?.pending ?? skills.value, at) : []),
    ...(personas.status === 'fulfilled' ? personaApprovals(personas.value?.candidates ?? personas.value, at) : []),
    ...(memories.status === 'fulfilled' ? memoryApprovals(memories.value, at) : []),
  ])
  const scoped = filterScope(merged, { sessionId })
  return {
    ok: true,
    scope: sessionId ? `session:${sessionId}` : 'global',
    partial: failed.length > 0,
    failed,
    total: scoped.length,
    // The session view shows the global queue size at its foot, so a person never has to guess.
    globalTotal: sessionId ? merged.length : scoped.length,
    items: scoped.sort((a, b) => String(b.stagedAt ?? '').localeCompare(String(a.stagedAt ?? ''))),
  }
}
