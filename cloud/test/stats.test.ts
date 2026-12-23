// Statistics: merged into one row while their hour is counted, then a row per shape.
import assert from 'node:assert/strict'
import { type TestContext, test } from 'node:test'

import { MAX_PENDING_SHAPES } from '../worker/analysis/stats.ts'
import { KEY, newProject, sqlOf } from './durable.ts'

type Project = Awaited<ReturnType<typeof newProject>>
const MIN = 60_000
const HOUR = 60 * MIN
const NOON = Date.UTC(2026, 11, 23, 12)

/** A project whose clock says `now`; `t.mock.timers.setTime` moves it. */
async function at(t: TestContext, now: number): Promise<Project> {
  t.mock.timers.enable({ apis: ['Date'], now })
  return newProject()
}

const sqlFor = (i: number) => `SELECT c${i} FROM t WHERE id = ?`

/** One process's report of a period starting at `start`: `calls` of 2 ms on each of `shapes`. */
async function report(project: Project, start: number, shapes: number, calls = 10, release: string | null = null) {
  const queries = Array.from({ length: shapes }, (_, i) => ({ sql: sqlFor(i), calls, totalMs: calls * 2, maxMs: calls, errors: 1, rows: calls }))
  const lines = [{ type: 'header', environment: 'production', release }, { type: 'stats', start, periodMs: 300_000, queries }]
  const r = await project.ingest(KEY, lines.map((l) => JSON.stringify(l)).join('\n'))
  assert.ok(r.ok)
}

const all = { backend: null, environment: null, fingerprint: null }
const count = (p: Project, table: string) => Number(sqlOf(p).exec(`SELECT COUNT(*) AS n FROM ${table}`).one().n)
const changes = (p: Project) => Number(sqlOf(p).exec('SELECT total_changes() AS n').one().n)
const totals = async (p: Project, hours = 24) => {
  const rows = await p.queries(all, hours, 500)
  const sum = (key: 'calls' | 'totalMs' | 'errors' | 'rows') => rows.reduce((n, r) => n + r[key], 0)
  return { shapes: rows.length, calls: sum('calls'), totalMs: sum('totalMs'), errors: sum('errors'), rows: sum('rows'), maxMs: Math.max(...rows.map((r) => r.maxMs)) }
}

test('a report is one row written, however many shapes it has', async (t) => {
  const p = await at(t, NOON + 10 * MIN)
  await report(p, NOON + 5 * MIN, 100)
  const before = changes(p)
  await report(p, NOON + 5 * MIN, 100, 30)
  assert.equal(changes(p) - before, 1)
  assert.deepEqual(await totals(p), { shapes: 100, calls: 4000, totalMs: 8000, errors: 200, rows: 4000, maxMs: 30 }, 'read back at once')
  assert.equal(count(p, 'query_stats'), 0)
})

test('an hour is written out once its late reports are in, and reads don’t change', async (t) => {
  const p = await at(t, NOON + 50 * MIN)
  await report(p, NOON + 45 * MIN, 3)
  t.mock.timers.setTime(NOON + HOUR + 4 * MIN)
  await report(p, NOON + 59 * MIN, 3)
  assert.deepEqual([count(p, 'stats_pending'), count(p, 'query_stats')], [1, 0], 'its last period arrived after the hour')
  t.mock.timers.setTime(NOON + HOUR + 11 * MIN)
  const before = await totals(p)
  assert.equal(before.calls, 60)
  await report(p, NOON + HOUR + 6 * MIN, 3)
  assert.deepEqual([count(p, 'stats_pending'), count(p, 'query_stats')], [1, 3])
  assert.equal((await totals(p)).calls, 90)
  assert.equal((await totals(p, 1)).calls, 30, 'the current hour only')
  // A process that couldn't reach the backend reports two hours late.
  t.mock.timers.setTime(NOON + 3 * HOUR)
  await report(p, NOON + 30 * MIN, 3)
  assert.equal((await totals(p)).calls, 120)
  assert.deepEqual([count(p, 'stats_pending'), count(p, 'query_stats')], [0, 6])
})

test('regressions count an hour once when it is both written out and pending', async (t) => {
  const p = await at(t, NOON - 30 * HOUR)
  for (let h = 30; h > 20; h--) {
    t.mock.timers.setTime(NOON - h * HOUR + 5 * MIN)
    await report(p, NOON - h * HOUR, 1, 100, 'r1')
  }
  t.mock.timers.setTime(NOON)
  const slow = JSON.stringify({ type: 'stats', start: NOON + HOUR, queries: [{ sql: sqlFor(0), calls: 100, totalMs: 5000, maxMs: 60 }] })
  const send = () => p.ingest(KEY, `{"type":"header","environment":"production","release":"r2"}\n${slow}`)
  await p.ingest(KEY, `{"type":"header","environment":"production","release":"r2"}`)
  t.mock.timers.setTime(NOON + HOUR + 5 * MIN)
  await send()
  // The same hour, already in rows: as a backend from before this version left it.
  const [{ backend }] = await p.streams()
  const [{ fingerprint }] = await p.queries(all, 48)
  sqlOf(p).exec('INSERT INTO query_stats VALUES (?, ?, ?, ?, 100, 5000, 60, 0, 0)', backend, 'production', fingerprint, NOON / HOUR + 1)
  const { regressions } = await p.regressions(backend, 'production')
  assert.equal(regressions.length, 1)
  assert.deepEqual([regressions[0].before.hours, regressions[0].before.calls], [10, 1000])
  assert.deepEqual([regressions[0].after.hours, regressions[0].after.calls, regressions[0].after.meanMs], [1, 200, 50])
})

test('the daily alarm writes out the hours of an app that went quiet', async (t) => {
  const p = await at(t, NOON)
  await report(p, NOON - 5 * MIN, 4)
  t.mock.timers.setTime(NOON + 25 * HOUR)
  await p.alarm()
  assert.deepEqual([count(p, 'stats_pending'), count(p, 'query_stats')], [0, 4])
  assert.equal((await totals(p, 48)).calls, 40)
})

test('an hour with too many shapes is written out at once, and nothing is lost', async (t) => {
  const p = await at(t, NOON + 10 * MIN)
  await report(p, NOON, MAX_PENDING_SHAPES)
  assert.deepEqual([count(p, 'stats_pending'), count(p, 'query_stats')], [0, MAX_PENDING_SHAPES])
  await report(p, NOON, 5)
  const [{ calls }] = await p.queries(all, 24, 1)
  assert.equal(calls, 20)
})

test('a period dated in the future counts now', async (t) => {
  const p = await at(t, NOON)
  await report(p, NOON + 1000 * HOUR, 1)
  await report(p, -5, 1)
  const [shape] = await p.queries(all, 1)
  assert.deepEqual([shape.calls, shape.lastSeen], [20, new Date(NOON).toISOString()])
})
