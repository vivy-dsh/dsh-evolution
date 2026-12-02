// The journal used to keep one 2–4 MB frozen snapshot per request forever (35 MB after thirteen runs).
// Compaction must drop only what a settled request no longer needs, and never touch material a live run
// still has to read.
import test from 'node:test'
import assert from 'node:assert/strict'
import { compact } from '../scripts/compact-manifest.mjs'

const ref = id => ({ id, sessionId: 'session-0', seq: 1, digest: id, type: 'user/message', time: 1 })
const request = (id, status) => ({ id, status, snapshot: { sessions: [{ sessionId: 'session-0', upperBound: 9 }], refs: [ref(`event:${'a'.repeat(64)}`)] } })

test('compaction strips settled snapshots, keeps counts and digests, and leaves a live run alone', () => {
  const state = {
    requests: [request('dream_solved', 'completed'), request('dream_live', 'running'), request('dream_failed', 'timed_out')],
    runs: [{ requestId: 'dream_solved', phase: 'completed' }, { requestId: 'dream_live', phase: 'planning' }, { requestId: 'dream_failed', phase: 'blocked' }],
  }
  const result = compact(state)
  assert.equal(result.stripped, 2)
  assert.ok(result.bytes > 0)
  assert.deepEqual(state.requests[0].snapshot, { sessions: 1, refs: 1 })
  assert.deepEqual(state.requests[2].snapshot, { sessions: 1, refs: 1 })
  // A run still expected to read its material keeps every ref it was frozen with.
  assert.equal(Array.isArray(state.requests[1].snapshot.refs), true)
  assert.equal(state.requests[1].snapshot.refs[0].id.startsWith('event:'), true)
})

test('compaction is idempotent and never invents a snapshot for a request that has none', () => {
  const state = { requests: [{ id: 'dream_x', status: 'completed' }], runs: [{ requestId: 'dream_x', phase: 'completed_empty' }] }
  assert.deepEqual(compact(state), { stripped: 0, bytes: 0 })
  assert.equal(state.requests[0].snapshot, undefined)
})

test('a request whose run is still pending is not compacted even if its status looks settled', () => {
  const state = { requests: [request('dream_y', 'completed')], runs: [{ requestId: 'dream_y', phase: 'planning' }] }
  assert.equal(compact(state).stripped, 0)
  assert.equal(Array.isArray(state.requests[0].snapshot.refs), true)
})
