/**
 * The one source the evolution panel approves for.
 *
 * Each candidate belongs to exactly one owner, and the panel that approves it is that owner's:
 * skill candidates here (the harness skill owner), persona proposals in the 人格 panel, memory
 * pins in the 记忆卡片 panel. This module therefore asks one source and writes none — and a
 * failed read can never be mistaken for an empty queue.
 * @module dsh-evolution/approvals
 */

/** A candidate older than this is marked stale in the list; it is never hidden or deleted. */
export const STALE_AFTER_DAYS = 30
const DAY_MS = 86_400_000

/** Which half of the skill chain produced this candidate, read off the request id. */
export function sourceOf(requestId) {
  if (typeof requestId !== 'string' || !requestId) return 'manual'
  if (requestId.startsWith('daydream_')) return 'daydream'
  if (requestId.startsWith('dream_') || requestId.startsWith('dream:')) return 'autodream'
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

/**
 * Mark the older of two pending candidates for the same skill. Nothing is written: the owner has no
 * supersede state, and the baseline check already refuses a stale approval at publish time.
 */
export function markSuperseded(items) {
  const newest = new Map()
  for (const item of items) {
    const prior = newest.get(item.target)
    if (!prior || String(item.stagedAt ?? '').localeCompare(String(prior.stagedAt ?? '')) > 0) newest.set(item.target, item)
  }
  return items.map(item => {
    const latest = newest.get(item.target)
    return latest && latest.id !== item.id ? { ...item, supersededBy: latest.id } : item
  })
}

/**
 * Ask the harness owner and shape its answer. A failed read degrades to `partial` instead of
 * failing the page — the same rule the rest of Evolution follows.
 * @param {{call: Function, now?: Function, timeoutMs?: number}} options - the wiring.
 * @returns {Promise<object>} the pending skill candidates.
 */
export async function collectApprovals({ call, now = () => Date.now(), timeoutMs = 2_000 } = {}) {
  const bounded = promise => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('owner timed out')), timeoutMs).unref?.()),
  ])
  try {
    const pending = await bounded(call('harness', '/pending', {}))
    const items = markSuperseded(skillApprovals(pending?.pending ?? pending, now()))
      .sort((a, b) => String(b.stagedAt ?? '').localeCompare(String(a.stagedAt ?? '')))
    return { ok: true, partial: false, failed: [], total: items.length, items }
  } catch {
    return { ok: true, partial: true, failed: ['harness'], total: 0, items: [] }
  }
}
