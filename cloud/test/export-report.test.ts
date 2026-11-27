import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { Project } from '../bindings/Project'
import type { ProjectSettings } from '../bindings/ProjectSettings'
import { type ReportInput, reportDoc, reportHtml, reportJson, reportMarkdown } from '../web/lib/export/report.ts'
import { queriesOf, withProject } from '../web/lib/queries.ts'
import { eventLog, missingParts, problemsOf, verdict } from '../web/lib/report.ts'
import { ITEMS_SQL, SOURCE_LINES, context, statement } from './fixtures.ts'

const SETTINGS: ProjectSettings = { slowMs: 100, loopMin: 5, chatty: 50, largeRows: 1000, liveSampleRate: 0.05, resendMs: 600_000 }
const PROJECT: Project = {
  id: '0123456789ab',
  name: 'Shop API',
  backends: [{ id: '1a2b3c4d', name: 'orders', dsn: null, orm: 'sequelize', createdAt: '', lastSeen: null }],
  settings: SETTINGS,
  createdAt: '',
}

/** An N+1 request, with every part of the report loaded, as the page has it. */
function input(overrides: Partial<ReportInput> = {}): ReportInput {
  const ctx = context()
  const statements = [statement(1, 'SELECT "id" FROM "orders"', { rows: 8 }), ...Array.from({ length: 8 }, (_, i) => statement(i + 2, ITEMS_SQL, { atMs: 3 + i }))]
  const request = withProject(PROJECT.id, {
    id: 41,
    backend: '1a2b3c4d',
    environment: 'production',
    release: 'r2',
    name: 'GET /orders',
    at: '2026-10-21T10:00:00.000Z',
    durationMs: 14,
    dbMs: 9,
    statements,
    findings: [{ issueId: 7, fingerprint: 'fp-items', kind: 'n_plus_one', severity: 'high', title: 'N+1' }],
  })
  const qs = queriesOf(request)
  const q = qs[1]
  const problems = problemsOf(q, qs, new Map([[7, ctx.detail]]), SETTINGS)
  return {
    q,
    project: PROJECT,
    verdict: verdict(q, problems),
    problems,
    details: [ctx.detail],
    source: ctx.sources[0],
    shape: { backend: '1a2b3c4d', fingerprint: 'fp-items', sampleSql: ITEMS_SQL, kind: 'select', tables: ['order_items'], calls: 3200, totalMs: 4100, meanMs: 1.28, maxMs: 31, errors: 0, rows: 3200, lastSeen: '2026-10-21T10:00:00.000Z' },
    regressions: undefined,
    ai: undefined,
    log: eventLog(request, qs),
    missing: missingParts(q, ctx.sources[0], undefined),
    url: 'https://ql.example/query/0123456789ab/41/2',
    exportedAt: new Date('2026-10-21T10:05:00.000Z'),
    ...overrides,
  }
}

test('the Markdown report holds every part of the page, in its order', () => {
  const md = reportMarkdown(reportDoc(input()))
  const headings = md.split('\n').filter((l) => /^#{1,3} /.test(l))
  assert.deepEqual(
    headings.map((h) => h.replace(/^#+ /, '')),
    [
      '1 problem with this query: SELECT "id" FROM "order_items" WHERE "order_id" = ?',
      'Summary',
      'What’s wrong',
      '1. Runs once per row of an earlier query: 8 times in this request',
      'How to fix it, with Sequelize',
      'Where in your code',
      'The query',
      'Its request: GET /orders',
      'This query, last 24 hours',
      'Not in this report',
    ],
  )
  // The evidence, the fix, the code around the line (its line marked), the query, the log, the totals.
  assert.match(md, /The same SELECT ran 8 times/)
  assert.match(md, /It runs once per row returned by:\n\n```sql\nSELECT "id" FROM "orders"\n```/)
  assert.match(md, /Order\.findAll\(\{ include: OrderItem \}\)/)
  assert.match(md, new RegExp(`> 42 \\| ${SOURCE_LINES[3].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  assert.match(md, /value hash ab/)
  assert.match(md, /\| ▶ SELECT "id" FROM "order_items" WHERE "order_id" = \? \(×8\) \|/)
  assert.match(md, /- \*\*Runs\*\*: 3,200/)
  assert.match(md, /Exported from QueryLens at 2026-10-21T10:05:00\.000Z: https:\/\/ql\.example\/query/)
})

test('a run without problems has no fix section, and a missing line says why', () => {
  const base = input()
  const q = { ...base.q, statement: { ...base.q.statement, origin: null, sql: 'SET time_zone = ?' }, findings: [] }
  const md = reportMarkdown(reportDoc(input({ q, problems: [], verdict: verdict(q, []), source: null, missing: missingParts(q, null, undefined) })))
  assert.match(md, /^# No problems in this run/)
  assert.match(md, /Your ORM or driver ran it on its own/)
  assert.match(md, /## Not in this report\n\n- The line of your code: your ORM or driver ran it/)
  assert.doesNotMatch(md, /How to fix it/)
})

test('the HTML report is one standalone page, with everything escaped', () => {
  const base = input()
  const q = { ...base.q, statement: { ...base.q.statement, sql: 'SELECT "<script>"' } }
  const html = reportHtml(reportDoc(input({ q })))
  assert.match(html, /^<!doctype html>/)
  assert.ok(!html.includes('<script>'), 'nothing from the data runs')
  assert.match(html, /&lt;script&gt;/)
  assert.match(html, /<tr class="mine">/)
  assert.ok(!/<link|src=/.test(html), 'no outside files')
})

test('the JSON report has the data behind every card', () => {
  const data = JSON.parse(reportJson(input()))
  assert.equal(data.verdict.title, '1 problem with this query')
  assert.equal(data.statement.sql, ITEMS_SQL)
  assert.equal(data.problems[0].issue.issue.id, 7)
  assert.equal(data.problems[0].whyFlagged, '5 or more runs in a row with different values, right after a query that returned rows (your project’s setting)')
  assert.equal(data.fix.code, 'Order.findAll({ include: OrderItem })')
  assert.equal(data.code.source.firstLine, 39)
  assert.equal(data.request.statements.length, 9)
  assert.equal(data.request.projectId, undefined, 'internal fields stay out')
  assert.equal(data.last24Hours.calls, 3200)
})
