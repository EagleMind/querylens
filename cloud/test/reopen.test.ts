import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ROLLOUT_MS, cameBack } from '../worker/issues/reopen.ts'

const RESOLVED = Date.UTC(2026, 11, 23, 12)
const MIN = 60_000
const releases = [
  { release: 'r2', firstSeenMs: RESOLVED - 5 * MIN },
  { release: 'r1', firstSeenMs: RESOLVED - 48 * 60 * MIN },
]

test('a request after the fix reopens the issue; one from before it, sent late, does not', () => {
  assert.equal(cameBack({ atMs: RESOLVED + MIN, release: 'r2' }, RESOLVED, releases, RESOLVED + MIN), true)
  assert.equal(cameBack({ atMs: RESOLVED - 1, release: 'r2' }, RESOLVED, releases, RESOLVED + MIN), false)
})

test('an instance still on the old release during a rollout does not', () => {
  assert.equal(cameBack({ atMs: RESOLVED + MIN, release: 'r1' }, RESOLVED, releases, RESOLVED + MIN), false)
})

test('the old release running long after the new one is a rollback, and does', () => {
  const later = releases[0].firstSeenMs + ROLLOUT_MS
  assert.equal(cameBack({ atMs: later, release: 'r1' }, RESOLVED, releases, later), true)
})

test('without releases, or with one not seen yet, any later request does', () => {
  assert.equal(cameBack({ atMs: RESOLVED, release: null }, RESOLVED, [], RESOLVED), true)
  assert.equal(cameBack({ atMs: RESOLVED + MIN, release: null }, RESOLVED, releases, RESOLVED + MIN), true)
  assert.equal(cameBack({ atMs: RESOLVED + MIN, release: 'r3' }, RESOLVED, releases, RESOLVED + MIN), true)
})
