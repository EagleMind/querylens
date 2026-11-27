// A query's whole report as one file: everything the report page says about it (verdict,
// problems and their evidence, the fix and any AI-written change, the line of code and the
// code around it, the query and its values, its request as an event log, its last 24 hours,
// and what couldn't be shown), as Markdown, a standalone HTML page, or JSON.
// The report is built once as sections of blocks; Markdown and HTML only lay it out.
// Numbers are exact (3,200 runs, not 3.2K): a file is read later, and pasted into tickets.
// Pure: no React, no I/O.
import type { IssueDetail } from '../../../bindings/IssueDetail'
import type { Project } from '../../../bindings/Project'
import type { QueryShape } from '../../../bindings/QueryShape'
import type { SourceSnippet } from '../../../bindings/SourceSnippet'
import type { SuggestionSeverity } from '../../../bindings/SuggestionSeverity'
import type { RegressionReport, SuggestionState } from '../../../shared/api'
import { fmtExact, fmtMs } from '../../../shared/format.ts'
import { FINDING_KINDS, ORMS } from '../../../shared/labels.ts'
import { type LiveQuery, STATEMENT_ACTION, describeProfile, mongoCommand, noOriginReason, valueSlots, valuesSent } from '../queries.ts'
import { type EventLog, type Missing, type Problem, type Verdict, coveredBy, primaryFix, slowNextStep, whyFlagged } from '../report.ts'
import { escapeHtml } from './formats.ts'

/** Everything the report page has loaded and worked out for one query. */
export interface ReportInput {
  q: LiveQuery
  project: Project
  verdict: Verdict
  problems: Problem[]
  /** The issues behind the query's findings, as loaded. */
  details: IssueDetail[]
  /** The code around the line; `null` when the SDK doesn't send it, `undefined` while loading. */
  source: SourceSnippet | null | undefined
  /** The last 24 hours; `null` with no statistics yet, `undefined` while loading. */
  shape: QueryShape | null | undefined
  regressions: RegressionReport | undefined
  ai: SuggestionState | undefined
  log: EventLog
  missing: Missing[]
  /** Where the report is, to link back to it. */
  url?: string
  /** When it was exported; now by default. */
  exportedAt?: Date
}

type Block =
  | { type: 'text'; text: string }
  | { type: 'pairs'; items: [string, string][] }
  | { type: 'code'; code: string; lang: string; title?: string }
  | { type: 'table'; columns: string[]; rows: string[][]; numeric?: number[] }
  | { type: 'list'; items: string[] }

interface Section {
  heading: string
  /** Sub-sections (one per problem). */
  level?: 2 | 3
  blocks: Block[]
}

export interface ReportDoc {
  title: string
  subtitle: string
  sections: Section[]
  footer: string
}

const SEVERITY_LABEL: Record<SuggestionSeverity, string> = { high: 'High', medium: 'Medium', low: 'Low' }

function plural(n: number, word: string): string {
  return `${fmtExact(n)} ${n === 1 ? word : `${word}s`}`
}

function serviceName(project: Project, id: string): string {
  return project.backends.find((b) => b.id === id)?.name ?? id
}

const pct = (r: number) => `${(r * 100).toFixed(1)}%`

/** The lines of the app that run this query, most often first (the issues' counts), this run's first. */
function linesOf(q: LiveQuery, details: IssueDetail[]): { origin: string; count: number }[] {
  const counts = new Map<string, number>()
  if (q.statement.origin) counts.set(q.statement.origin, 0)
  for (const d of details) for (const o of d.origins) counts.set(o.origin, Math.max(counts.get(o.origin) ?? 0, o.count))
  return [...counts]
    .map(([origin, count]) => ({ origin, count }))
    .sort((a, b) => Number(b.origin === q.statement.origin) - Number(a.origin === q.statement.origin) || b.count - a.count)
}

function summary(i: ReportInput): Section {
  const { q } = i
  const s = q.statement
  const action = STATEMENT_ACTION[q.type]
  const siblings = q.request.statements.length
  return {
    heading: 'Summary',
    blocks: [
      {
        type: 'pairs',
        items: [
          ['Verdict', i.verdict.title],
          ['Took', `${fmtMs(s.durationMs)}${i.project.settings ? ` (your limit: ${fmtMs(i.project.settings.slowMs)})` : ''}`],
          ['Rows', `${fmtExact(s.rows)} ${action === 'write' ? 'written' : action === 'read' ? 'returned' : ''}`.trim()],
          ['Result', s.error ? `Failed: ${s.error}` : 'Succeeded'],
          ['In its request', `statement ${s.seq} of ${siblings}`],
          ['Request', q.request.name],
          ['Service', serviceName(i.project, q.request.backend)],
          ['Environment', q.request.environment],
          ['Release', q.request.release ?? 'not reported'],
          ['Ran at', new Date(q.at).toISOString()],
        ],
      },
    ],
  }
}

function problemSections(i: ReportInput): Section[] {
  if (i.problems.length === 0) return []
  const settings = i.project.settings
  const intro: Section = {
    heading: i.problems.length === 1 ? 'What’s wrong' : 'What’s wrong, most serious first',
    blocks: [{ type: 'list', items: i.problems.map((p) => `${p.headline} (${FINDING_KINDS[p.kind]}, ${SEVERITY_LABEL[p.severity].toLowerCase()})`) }],
  }
  const each = i.problems.map((p, n): Section => {
    const issue = p.detail?.issue
    const blocks: Block[] = []
    if (p.kind === 'query_errors' && i.q.statement.error) blocks.push({ type: 'code', code: i.q.statement.error, lang: 'text', title: 'The database’s error' })
    else if (issue) blocks.push({ type: 'text', text: issue.detail })
    if (p.causedBy) blocks.push({ type: 'text', text: `Likely caused by “${p.causedBy.headline.toLowerCase()}”: the fix covers both.` })
    if (p.detail?.parentSql) blocks.push({ type: 'code', code: p.detail.parentSql, lang: 'sql', title: 'It runs once per row returned by' })
    const releases =
      issue?.firstRelease && issue.lastRelease
        ? issue.firstRelease === issue.lastRelease
          ? `${issue.firstRelease} only`
          : `first in ${issue.firstRelease}, still in ${issue.lastRelease}`
        : null
    blocks.push({
      type: 'pairs',
      items: [
        ['Problem', `${FINDING_KINDS[p.kind]}, ${SEVERITY_LABEL[p.severity].toLowerCase()} severity`],
        ['Why it’s flagged', whyFlagged(p.kind, settings)],
        ...(issue
          ? ([
              ['Issue', `#${issue.id}, ${issue.status}${issue.regressed ? ', came back after it was marked resolved' : ''}`],
              ['Seen', `${plural(issue.timesSeen, 'request')}, ${plural(issue.occurrences, 'occurrence')}, first ${issue.firstSeen}, last ${issue.lastSeen}`],
              ['Time it cost', `${fmtMs(issue.impactMs)} of database time, all requests together`],
              ...(issue.culprit ? ([['Line most often responsible', issue.culprit]] as [string, string][]) : []),
            ] as [string, string][])
          : []),
        ...(releases ? ([['Releases', releases]] as [string, string][]) : []),
      ],
    })
    return { heading: `${n + 1}. ${p.headline}`, level: 3, blocks }
  })
  return [intro, ...each]
}

function fixSection(i: ReportInput): Section | null {
  const primary = primaryFix(i.problems)
  const slow = i.problems.some((p) => p.kind === 'slow_query')
  if (!primary) {
    if (!slow) return null
    const step = slowNextStep(i.q)
    return { heading: 'What to check next', blocks: [{ type: 'text', text: step.text }, { type: 'code', code: step.code, lang: 'sql' }] }
  }
  const fix = primary.detail!.fix!
  const covered = coveredBy(i.problems, primary)
  const blocks: Block[] = [{ type: 'text', text: fix.text }]
  if (fix.code) blocks.push({ type: 'code', code: fix.code, lang: fix.orm ? 'js' : 'sql', title: fix.orm ? `With ${ORMS[fix.orm]}` : 'The change' })
  if (fix.ddl) blocks.push({ type: 'code', code: `${fix.ddl};`, lang: 'sql', title: 'Schema change' })
  blocks.push({
    type: 'pairs',
    items: [
      ['Fixes', covered.map((p) => p.headline).join('; ')],
      ['Schema change', fix.ddl ? 'Yes, above' : 'None needed'],
    ],
  })
  const suggestion = i.ai?.suggestion
  if (suggestion) {
    blocks.push({ type: 'text', text: `AI-written change${i.ai?.stale ? ' (written before the issue or its code last changed)' : ''}: ${suggestion.summary}` })
    blocks.push({ type: 'code', code: suggestion.before, lang: 'js', title: `${suggestion.file}:${suggestion.line}, as it is` })
    blocks.push({ type: 'code', code: suggestion.after, lang: 'js', title: 'As it should be' })
    if (suggestion.notes.length) blocks.push({ type: 'list', items: suggestion.notes })
    blocks.push({ type: 'pairs', items: [['Written by', `${suggestion.model}, ${suggestion.createdAt}`]] })
  }
  // The other problems' own fixes.
  for (const p of i.problems.filter((x) => !covered.includes(x) && x.detail?.fix)) {
    const f = p.detail!.fix!
    blocks.push({ type: 'text', text: `${p.headline}: ${f.text}` })
    if (f.code) blocks.push({ type: 'code', code: f.code, lang: f.orm ? 'js' : 'sql' })
    if (f.ddl) blocks.push({ type: 'code', code: `${f.ddl};`, lang: 'sql', title: 'Schema change' })
  }
  return { heading: `How to fix it${fix.orm ? `, with ${ORMS[fix.orm]}` : ''}`, blocks }
}

function codeSection(i: ReportInput): Section {
  const s = i.q.statement
  const blocks: Block[] = []
  if (s.origin) blocks.push({ type: 'pairs', items: [['Line', s.origin]] })
  else blocks.push({ type: 'text', text: capitalize(noOriginReason(s)) })
  if (i.source) {
    const width = String(i.source.firstLine + i.source.lines.length - 1).length
    const line = Number(i.source.origin.split(':').pop())
    blocks.push({
      type: 'code',
      lang: 'js',
      title: i.source.origin,
      code: i.source.lines.map((l, n) => `${i.source!.firstLine + n === line ? '>' : ' '} ${String(i.source!.firstLine + n).padStart(width)} | ${l}`).join('\n'),
    })
  }
  const lines = linesOf(i.q, i.details)
  if (lines.length > 1) {
    blocks.push({ type: 'table', columns: ['Line of code', 'Runs it in the issue'], rows: lines.map((l) => [l.origin, l.count ? fmtExact(l.count) : 'this run']), numeric: [1] })
  }
  return { heading: 'Where in your code', blocks }
}

function querySection(i: ReportInput): Section {
  const { q } = i
  const s = q.statement
  const mongo = mongoCommand(s.sql) !== null
  const sent = valuesSent(s)
  const action = STATEMENT_ACTION[q.type]
  const tables = i.shape?.tables ?? []
  const blocks: Block[] = [{ type: 'code', code: s.sql, lang: mongo ? 'json' : 'sql' }]
  if (sent && s.params.length) {
    blocks.push({ type: 'table', columns: ['Value', 'As sent'], rows: s.params.map((p, n) => [mongo ? String(n + 1) : `$${n + 1}`, p === null ? 'NULL' : p]) })
  }
  const slots = valueSlots(s.sql)
  const profiled = (s.vp ?? []).flatMap((p, n) => (p ? [[slots[n] ?? `#${n + 1}`, describeProfile(p)]] : []))
  if (!sent && profiled.length) blocks.push({ type: 'table', columns: ['Value', 'What it was like'], rows: profiled })
  blocks.push({
    type: 'pairs',
    items: [
      ['Values', sent ? (s.params.length ? `${s.params.length} sent, above` : 'None') : `Kept in your app: the SDK sends the query without them (value hash ${s.params[0]?.slice(1) ?? '?'})`],
      ['Reads or writes', `${action === 'read' ? 'Reads' : action === 'write' ? 'Writes' : 'Other'} (${q.verb})`],
      ...(tables.length ? ([[mongo ? 'Collections' : 'Tables', tables.join(', ')]] as [string, string][]) : []),
      ['Connection', `#${s.conn}`],
      ['Fingerprint', s.fingerprint],
    ],
  })
  return { heading: mongo ? 'The command' : 'The query', blocks }
}

function requestSection(i: ReportInput): Section {
  const { log, q } = i
  const rows: string[][] = []
  for (const line of log.lines) {
    const at = `+${fmtMs(line.at)}`
    if (line.type === 'start') rows.push([at, '', 'Request started', '', '', ''])
    else if (line.type === 'end') rows.push([at, '', 'Response sent', '', '', ''])
    else if (line.type === 'code') rows.push([at, fmtMs(line.durationMs), 'In your code', '', '', ''])
    else {
      const first = line.runs[0].statement
      const mine = line.runs.some((r) => r.id === q.id)
      const runs = line.runs.length > 1 ? ` (×${line.runs.length})` : ''
      rows.push([
        at,
        fmtMs(line.durationMs),
        `${mine ? '▶ ' : ''}${first.sql}${runs}`,
        first.origin ?? 'none',
        `#${first.conn}`,
        `${fmtExact(line.rows)}${line.kinds.length ? `, ${line.kinds.map((k) => FINDING_KINDS[k]).join(', ')}` : ''}`,
      ])
    }
  }
  const statements = q.request.statements.length
  return {
    heading: `Its request: ${q.request.name}`,
    blocks: [
      {
        type: 'text',
        text: `${fmtMs(log.totalMs)} in total: ${fmtMs(log.dbMs)} in the database (${plural(statements, 'statement')} on ${plural(log.connections, 'connection')}), ${fmtMs(log.codeMs)} in your code. ▶ marks this query.`,
      },
      { type: 'table', columns: ['When', 'Took', 'Event', 'Code', 'Connection', 'Rows, problems'], rows, numeric: [0, 1] },
    ],
  }
}

function historySection(i: ReportInput): Section {
  const shape = i.shape
  const report = i.regressions
  const blocks: Block[] = []
  if (shape === undefined) blocks.push({ type: 'text', text: 'Still loading when the report was exported.' })
  else if (shape === null) blocks.push({ type: 'text', text: 'No statistics for this query yet.' })
  else {
    blocks.push({
      type: 'pairs',
      items: [
        ['Runs', fmtExact(shape.calls)],
        ['Average', fmtMs(shape.meanMs)],
        ['Slowest', fmtMs(shape.maxMs)],
        ['Failed', fmtExact(shape.errors)],
        ['Total time', fmtMs(shape.totalMs)],
        ['Rows', `${fmtExact(shape.rows)} returned or written`],
        ['Last seen', shape.lastSeen],
      ],
    })
  }
  const regressions = report?.regressions.filter((g) => g.fingerprint === i.q.statement.fingerprint) ?? []
  const since = report?.baseline.kind === 'release' ? `since release ${report.baseline.release}` : 'over the last day'
  for (const g of regressions) {
    blocks.push({
      type: 'text',
      text:
        g.regression === 'slower'
          ? `Slower ${since}: ${fmtMs(g.before.meanMs)} per run before (${fmtExact(g.before.calls)} runs), ${fmtMs(g.after.meanMs)} now (${fmtExact(g.after.calls)} runs).`
          : `Failing more ${since}: ${pct(g.before.errorRate)} of runs before, ${pct(g.after.errorRate)} now.`,
    })
  }
  return { heading: 'This query, last 24 hours', blocks }
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** The report as sections, in the page's reading order. */
export function reportDoc(i: ReportInput): ReportDoc {
  const s = i.q.statement
  const sections: Section[] = [summary(i), ...problemSections(i)]
  const fix = fixSection(i)
  if (fix) sections.push(fix)
  sections.push(codeSection(i), querySection(i), requestSection(i), historySection(i))
  if (i.missing.length) sections.push({ heading: 'Not in this report', blocks: [{ type: 'list', items: i.missing.map((m) => `${m.what}: ${m.why}`) }] })
  const at = (i.exportedAt ?? new Date()).toISOString()
  // A project's first service often has the project's name: said once.
  const where = [...new Set([i.project.name, serviceName(i.project, i.q.request.backend)])]
  return {
    title: `${i.verdict.title}: ${s.sql.length > 80 ? `${s.sql.slice(0, 79)}…` : s.sql}`,
    subtitle: [...where, i.q.request.name, `request ${i.q.request.id}`, `statement ${s.seq}`].join(', '),
    sections,
    footer: `Exported from QueryLens at ${at}${i.url ? `: ${i.url}` : ''}`,
  }
}

// ───────────────────────────── Markdown ─────────────────────────────

function mdCell(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

function fence(code: string): string {
  const longest = Math.max(2, ...(code.match(/`+/g) ?? []).map((m) => m.length))
  return '`'.repeat(longest + 1)
}

function mdBlock(b: Block): string {
  switch (b.type) {
    case 'text':
      return b.text
    case 'pairs':
      return b.items.map(([k, v]) => `- **${k}**: ${v.replace(/\r?\n/g, ' ')}`).join('\n')
    case 'list':
      return b.items.map((x) => `- ${x.replace(/\r?\n/g, ' ')}`).join('\n')
    case 'code': {
      const f = fence(b.code)
      return `${b.title ? `${b.title}:\n\n` : ''}${f}${b.lang}\n${b.code}\n${f}`
    }
    case 'table':
      return [`| ${b.columns.map(mdCell).join(' | ')} |`, `| ${b.columns.map((_, n) => (b.numeric?.includes(n) ? '---:' : '---')).join(' | ')} |`, ...b.rows.map((r) => `| ${r.map(mdCell).join(' | ')} |`)].join('\n')
  }
}

export function reportMarkdown(doc: ReportDoc): string {
  const parts = [`# ${doc.title}`, `_${doc.subtitle}_`]
  for (const s of doc.sections) parts.push(`${'#'.repeat(s.level ?? 2)} ${s.heading}`, ...s.blocks.map(mdBlock))
  parts.push('---', `_${doc.footer}_`)
  return `${parts.join('\n\n')}\n`
}

// ───────────────────────────── HTML ─────────────────────────────

function htmlBlock(b: Block): string {
  const e = escapeHtml
  switch (b.type) {
    case 'text':
      return `<p>${e(b.text)}</p>`
    case 'pairs':
      return `<dl>${b.items.map(([k, v]) => `<dt>${e(k)}</dt><dd>${e(v)}</dd>`).join('')}</dl>`
    case 'list':
      return `<ul>${b.items.map((x) => `<li>${e(x)}</li>`).join('')}</ul>`
    case 'code':
      return `<figure>${b.title ? `<figcaption>${e(b.title)}</figcaption>` : ''}<pre><code class="${e(b.lang)}">${e(b.code)}</code></pre></figure>`
    case 'table':
      return `<div class="scroll"><table><thead><tr>${b.columns.map((c, n) => `<th${b.numeric?.includes(n) ? ' class="n"' : ''}>${e(c)}</th>`).join('')}</tr></thead><tbody>${b.rows
        .map((r) => `<tr${r.some((c) => c.startsWith('▶')) ? ' class="mine"' : ''}>${r.map((c, n) => `<td${b.numeric?.includes(n) ? ' class="n"' : ''}>${e(c)}</td>`).join('')}</tr>`)
        .join('')}</tbody></table></div>`
  }
}

const CSS = `
:root{color-scheme:light dark;--fg:#1d1b26;--muted:#6b6880;--line:#e4e2ec;--brand:#6d4aff;--wash:#f4f1ff;--code:#f7f6fb}
@media (prefers-color-scheme:dark){:root{--fg:#ecebf2;--muted:#9a97ad;--line:#2c2a38;--wash:#211b38;--code:#17161f}}
body{font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--fg);max-width:60rem;margin:2.5rem auto;padding:0 1.25rem}
h1{font-size:1.4rem;margin:0 0 .25rem;border-left:3px solid var(--brand);padding-left:.75rem}
.sub{color:var(--muted);margin:0 0 2rem;padding-left:calc(.75rem + 3px);font-family:ui-monospace,monospace;font-size:.8rem}
h2{font-size:1.05rem;margin:2.25rem 0 .75rem;padding-bottom:.35rem;border-bottom:1px solid var(--line)}
h3{font-size:.95rem;margin:1.5rem 0 .5rem}
dl{display:grid;grid-template-columns:max-content 1fr;gap:.3rem 1.25rem;margin:.75rem 0}
dt{color:var(--muted)}dd{margin:0}
pre{background:var(--code);border:1px solid var(--line);border-radius:6px;padding:.75rem 1rem;overflow:auto;font:12.5px/1.5 ui-monospace,"Cascadia Code",monospace;white-space:pre-wrap}
figure{margin:.75rem 0}figcaption{font-size:.8rem;color:var(--muted);margin-bottom:.3rem}
.scroll{overflow:auto}table{border-collapse:collapse;width:100%;font-size:12.5px}
th,td{border-bottom:1px solid var(--line);padding:.35rem .6rem;text-align:left;vertical-align:top}
td{font-family:ui-monospace,monospace}th{color:var(--muted);font-weight:500}
.n{text-align:right;white-space:nowrap}tr.mine td{background:var(--wash)}
footer{margin-top:3rem;color:var(--muted);font-size:.8rem;border-top:1px solid var(--line);padding-top:.75rem}
@media print{body{margin:0;max-width:none}pre{white-space:pre-wrap}}
`

export function reportHtml(doc: ReportDoc): string {
  const e = escapeHtml
  const body = doc.sections.map((s) => `<section><h${s.level ?? 2}>${e(s.heading)}</h${s.level ?? 2}>${s.blocks.map(htmlBlock).join('\n')}</section>`).join('\n')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${e(doc.title)}</title>
<style>${CSS}</style>
</head>
<body>
<h1>${e(doc.title)}</h1>
<p class="sub">${e(doc.subtitle)}</p>
${body}
<footer>${e(doc.footer)}</footer>
</body>
</html>
`
}

// ───────────────────────────── JSON ─────────────────────────────

/** Everything behind the report, as data: for scripts, tickets and AI tools. */
export function reportJson(i: ReportInput): string {
  const { projectId: _p, key: _k, arrivedAt: _a, ...request } = i.q.request as typeof i.q.request & { arrivedAt?: unknown }
  const primary = primaryFix(i.problems)
  const data = {
    exportedAt: (i.exportedAt ?? new Date()).toISOString(),
    url: i.url ?? null,
    project: { id: i.project.id, name: i.project.name, settings: i.project.settings },
    service: serviceName(i.project, i.q.request.backend),
    verdict: i.verdict,
    statement: i.q.statement,
    problems: i.problems.map((p) => ({
      kind: p.kind,
      severity: p.severity,
      headline: p.headline,
      whyFlagged: whyFlagged(p.kind, i.project.settings),
      causedBy: p.causedBy?.headline ?? null,
      issue: p.detail,
    })),
    fix: primary?.detail?.fix ?? null,
    nextStep: !primary && i.problems.some((p) => p.kind === 'slow_query') ? slowNextStep(i.q) : null,
    aiSuggestion: i.ai?.suggestion ? { ...i.ai.suggestion, stale: i.ai.stale } : null,
    code: { origin: i.q.statement.origin, noOriginReason: i.q.statement.origin ? null : noOriginReason(i.q.statement), source: i.source ?? null, lines: linesOf(i.q, i.details) },
    request: { ...request, totalMs: i.log.totalMs, dbMs: i.log.dbMs, codeMs: i.log.codeMs, connections: i.log.connections },
    last24Hours: i.shape ?? null,
    regressions: i.regressions?.regressions.filter((g) => g.fingerprint === i.q.statement.fingerprint) ?? [],
    baseline: i.regressions?.baseline ?? null,
    notInReport: i.missing,
  }
  return `${JSON.stringify(data, null, 2)}\n`
}
