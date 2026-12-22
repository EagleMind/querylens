// What the project remembers, from envelopes the real SDK writes.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'

import { KEY, newProject } from './durable.ts'

const { createMonitor } = createRequire(import.meta.url)('../../integrations/node/monitor.cjs')

type Project = Awaited<ReturnType<typeof newProject>>

function sdk(project: Project, release: string | null = null) {
  const send = async (body: string) => {
    const r = await project.ingest(KEY, body)
    return r.ok ? { status: 202, body: JSON.stringify({ config: r.config }) } : { status: r.status, body: '' }
  }
  const monitor = createMonitor({ dsn: `https://${KEY}@h.test/0123456789ab`, environment: 'production', release, sampleRate: 0, send }, {})
  return {
    flush: () => monitor.flush() as Promise<void>,
    /** One request running a SELECT per id on each table. */
    request(name: string, tables: string[], { runs = 20, ms = 2 } = {}) {
      const t = monitor.startTransaction(name)
      for (const table of tables) {
        for (let i = 0; i < runs; i++) {
          const sql = `SELECT * FROM ${table} WHERE id = $1`
          monitor.record(t, { started: t.t0 + i, durationMs: ms, sql, params: [String(i)], raw: [i], rows: 1, error: null, origin: () => `src/${table}.js:1`, conn: 1, dialect: 'postgres' })
        }
      }
      monitor.endTransaction(t)
    },
  }
}

test('an issue’s totals cover every request, not the ones sent', async () => {
  const project = await newProject()
  const app = sdk(project)
  for (let i = 0; i < 1000; i++) app.request('GET /orders', ['items'])
  app.request('GET /orders', ['users'])
  await app.flush()

  assert.equal((await project.requests(null, 100)).length, 2, 'one request sent per problem')
  const issues = await project.issues({ sort: 'impact' })
  assert.deepEqual(
    issues.map((i) => [i.kind, i.culprit, i.timesSeen, i.occurrences, i.impactMs]),
    [
      ['n_plus_one', 'src/items.js:1', 1000, 1000, 40_000],
      ['n_plus_one', 'src/users.js:1', 1, 1, 40],
    ],
  )
  // The statistics, which always counted everything, agree.
  const [top] = await project.queries({ backend: null, environment: null, fingerprint: null }, 24)
  assert.deepEqual([top.calls, top.totalMs], [20_000, 40_000])
})

test('counts add up over reports, and only on the routes the issue was seen on', async () => {
  const project = await newProject()
  const app = sdk(project)
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < 10; i++) app.request('GET /orders', ['items'])
    await app.flush()
  }
  const total = async () => (await project.issues({})).map((i) => [i.kind, i.timesSeen])
  assert.deepEqual(await total(), [['n_plus_one', 30]])
  const [issue] = await project.issues({})
  const { fingerprint } = (await project.issue(issue.id))!
  assert.ok(fingerprint)
  const entry = { sql: 'SELECT * FROM items WHERE id = $1', problems: ['loop'], requests: 7, calls: 140, totalMs: 1, errors: 0, last: Date.now() }
  const repeats = (name: string) => project.ingest(KEY, `{"type":"repeats","entries":[${JSON.stringify({ name, ...entry })}]}`)
  await repeats('GET /elsewhere')
  assert.deepEqual(await total(), [['n_plus_one', 30]], 'never evaluated there')
  await repeats('GET /orders')
  assert.deepEqual(await total(), [['n_plus_one', 37]])
})

test('slow statements and busy requests are counted too', async () => {
  const project = await newProject()
  const app = sdk(project)
  for (let i = 0; i < 5; i++) {
    app.request('GET /report', ['reports'], { runs: 1, ms: 400 })
    app.request('GET /busy', ['a', 'b', 'c'], { runs: 20, ms: 1 })
  }
  await app.flush()
  const issues = await project.issues({})
  const of = (kind: string) => issues.filter((i) => i.kind === kind).map((i) => [i.timesSeen, i.impactMs])
  assert.deepEqual(of('slow_query'), [[5, 2000]])
  assert.deepEqual(of('chatty_request'), [[5, 300]])
  assert.deepEqual(of('n_plus_one'), [[5, 100], [5, 100], [5, 100]])
})

test('a resolved issue comes back on a request after the fix, not on an echo from before it', async () => {
  const project = await newProject()
  const old = sdk(project, 'r1')
  old.request('GET /orders', ['items'])
  await old.flush()
  const [{ id }] = await project.issues({})
  const state = async () => {
    const { issue } = (await project.issue(id))!
    return [issue.status, issue.regressed]
  }
  await new Promise((ok) => setTimeout(ok, 5))
  // r2 rolls out, with the fix, and the issue is resolved.
  const fixed = sdk(project, 'r2')
  fixed.request('GET /orders', ['items'], { runs: 1 })
  await fixed.flush()
  await project.setStatus(id, 'resolved')
  await new Promise((ok) => setTimeout(ok, 5))

  const straggler = sdk(project, 'r1')
  straggler.request('GET /orders', ['items'])
  await straggler.flush()
  assert.deepEqual(await state(), ['resolved', false], 'an instance still on r1')

  const broken = sdk(project, 'r2')
  broken.request('GET /orders', ['items'])
  await broken.flush()
  assert.deepEqual(await state(), ['unresolved', true], 'the fix’s own release')
})
