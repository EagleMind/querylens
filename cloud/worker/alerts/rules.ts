// What email alerts are about: checking the settings the dashboard saves, which issues match
// the rules, the per-issue cooldown, and the email an issue becomes. No I/O: the Project
// Durable Object stores and sends.
import type { FindingKind } from '../../bindings/FindingKind'
import type { Issue } from '../../bindings/Issue'
import type { SuggestionSeverity } from '../../bindings/SuggestionSeverity'
import {
  type AlertRules,
  DEFAULT_RULES,
  DEFAULT_SMTP,
  type EmailAlertsUpdate,
  type SmtpConfig,
} from '../../shared/alerts.ts'
import { fmtMs } from '../../shared/format.ts'
import { FINDING_KINDS } from '../../shared/labels.ts'
import { type Mail, escapeHtml } from './mime.ts'
import { BLOCKED_PORT } from './smtp.ts'

export type IssueChange = 'new' | 'regressed'

const KINDS = Object.keys(FINDING_KINDS) as FindingKind[]
const SEVERITY_RANK: Record<SuggestionSeverity, number> = { low: 0, medium: 1, high: 2 }
const ADDRESS = /^[^\s@<>,;"()[\]\\]+@[^\s@<>,;"()[\]\\]+\.[^\s@<>,;"()[\]\\]+$/
const HOST = /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/
export const MAX_RECIPIENTS = 20
const MAX_COOLDOWN_MINUTES = 7 * 24 * 60

/** A setting the dashboard sent that can't be saved; its message is for the user. */
export class AlertSettingsError extends Error {}

/** The stored record (the password is kept apart). */
export interface StoredAlerts {
  smtp: SmtpConfig
  rules: AlertRules
  /** The dashboard's address, for links in emails: where the settings were last saved from. */
  dashboardUrl: string | null
}

export const EMPTY_ALERTS: StoredAlerts = { smtp: DEFAULT_SMTP, rules: DEFAULT_RULES, dashboardUrl: null }

export function isAddress(s: string): boolean {
  return s.length <= 254 && ADDRESS.test(s)
}

/** Comma-, semicolon- or whitespace-separated addresses, or a list of them. */
export function parseRecipients(input: string | string[]): string[] {
  const all = (Array.isArray(input) ? input.join(',') : input).split(/[\s,;]+/).filter(Boolean)
  return [...new Set(all)]
}

/** The stored settings with the dashboard's changes applied; throws `AlertSettingsError`. */
export function mergeAlerts(current: StoredAlerts, patch: EmailAlertsUpdate): StoredAlerts {
  const smtp = { ...current.smtp }
  const p: Partial<SmtpConfig> = (typeof patch?.smtp === 'object' && patch.smtp) || {}
  if (p.host !== undefined) {
    const host = String(p.host).trim().toLowerCase()
    if (host && (!HOST.test(host) || host.length > 253)) throw new AlertSettingsError('The SMTP host is a name like smtp.example.com.')
    smtp.host = host
  }
  if (p.port !== undefined) {
    const port = Number(p.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new AlertSettingsError('The SMTP port is a number from 1 to 65535.')
    if (port === BLOCKED_PORT) throw new AlertSettingsError('Workers can’t connect on port 25: use 587 (STARTTLS) or 465 (TLS).')
    smtp.port = port
  }
  if (p.security !== undefined) {
    if (p.security !== 'starttls' && p.security !== 'tls') throw new AlertSettingsError('Security is STARTTLS or TLS.')
    smtp.security = p.security
  }
  if (p.username !== undefined) smtp.username = String(p.username).trim().slice(0, 256)
  if (p.from !== undefined) {
    const from = String(p.from).trim()
    if (from && !isAddress(from)) throw new AlertSettingsError(`“${from}” isn’t an email address.`)
    smtp.from = from
  }
  if (p.recipients !== undefined) {
    const list = parseRecipients(p.recipients)
    const bad = list.find((a) => !isAddress(a))
    if (bad) throw new AlertSettingsError(`“${bad}” isn’t an email address.`)
    if (list.length > MAX_RECIPIENTS) throw new AlertSettingsError(`At most ${MAX_RECIPIENTS} recipients.`)
    smtp.recipients = list
  }

  const rules = { ...current.rules }
  const r: Partial<AlertRules> = (typeof patch?.rules === 'object' && patch.rules) || {}
  if (r.enabled !== undefined) rules.enabled = Boolean(r.enabled)
  if (r.onNew !== undefined) rules.onNew = Boolean(r.onNew)
  if (r.onRegressed !== undefined) rules.onRegressed = Boolean(r.onRegressed)
  if (r.kinds !== undefined) {
    if (!Array.isArray(r.kinds)) throw new AlertSettingsError('Kinds is a list.')
    rules.kinds = KINDS.filter((k) => (r.kinds as string[]).includes(k))
  }
  if (r.minSeverity !== undefined) {
    if (!(r.minSeverity in SEVERITY_RANK)) throw new AlertSettingsError('Severity is low, medium or high.')
    rules.minSeverity = r.minSeverity
  }
  if (r.cooldownMinutes !== undefined) {
    const m = Number(r.cooldownMinutes)
    if (!Number.isFinite(m)) throw new AlertSettingsError('The cooldown is a number of minutes.')
    rules.cooldownMinutes = Math.round(Math.min(MAX_COOLDOWN_MINUTES, Math.max(1, m)))
  }
  return { ...current, smtp, rules }
}

/** What's missing before an email can go out; `null` when nothing is. */
export function notReady(smtp: SmtpConfig, passwordSet: boolean): string | null {
  if (!smtp.host) return 'Set the SMTP host.'
  if (!smtp.from) return 'Set the From address.'
  if (smtp.recipients.length === 0) return 'Add a recipient.'
  if (smtp.username && !passwordSet) return 'Set the SMTP password, or clear the username.'
  return null
}

/** Whether an issue that was just created or regressed is emailed about. */
export function matches(rules: AlertRules, issue: Pick<Issue, 'kind' | 'severity'>, change: IssueChange): boolean {
  if (!rules.enabled) return false
  if (change === 'new' ? !rules.onNew : !rules.onRegressed) return false
  if (!rules.kinds.includes(issue.kind)) return false
  return SEVERITY_RANK[issue.severity] >= SEVERITY_RANK[rules.minSeverity]
}

/** Whether the issue's last email (`lastSentMs`, `null`: never) is long enough ago for another. */
export function cooledDown(lastSentMs: number | null, nowMs: number, cooldownMinutes: number): boolean {
  return lastSentMs === null || nowMs - lastSentMs >= cooldownMinutes * 60_000
}

/** Everything an alert email says about an issue. */
export interface AlertFacts {
  project: { id: string; name: string }
  backend: string | null
  issue: Issue
  change: IssueChange
  sql: string
  /** The statement's time in the request that raised the alert, ms. */
  durationMs: number | null
  /** The query report: that request's statement. */
  report: { request: number; seq: number } | null
  dashboardUrl: string | null
}

function when(iso: string): string {
  return `${iso.slice(0, 16).replace('T', ' ')} UTC`
}

export function reportUrl(f: AlertFacts): string | null {
  if (!f.dashboardUrl || !f.report) return null
  return `${f.dashboardUrl}/queries/${encodeURIComponent(f.project.id)}/${f.report.request}/${f.report.seq}`
}

export function alertMail(f: AlertFacts, smtp: Pick<SmtpConfig, 'from' | 'recipients'>): Mail {
  const { issue } = f
  const kind = FINDING_KINDS[issue.kind] ?? issue.kind
  const what = f.change === 'regressed' ? `Regressed ${kind.toLowerCase()}` : `New ${kind.toLowerCase()}`
  const subject = `[${f.project.name}] ${what}: ${issue.title}`
  const link = reportUrl(f)
  const facts: [string, string][] = [
    ['Project', f.backend ? `${f.project.name} · ${f.backend} · ${issue.environment}` : `${f.project.name} · ${issue.environment}`],
    ['Severity', issue.severity],
    ['Code', issue.culprit ?? 'unknown'],
    ['Route', issue.transaction ?? 'unknown'],
    ...(f.durationMs !== null ? ([['This run', fmtMs(f.durationMs)]] as [string, string][]) : []),
    ['Seen', `${issue.timesSeen} request${issue.timesSeen === 1 ? '' : 's'}, ${fmtMs(issue.impactMs)} in all`],
    ['First seen', when(issue.firstSeen)],
    ['Last seen', when(issue.lastSeen)],
    ...(issue.lastRelease ? ([['Release', issue.lastRelease]] as [string, string][]) : []),
  ]
  const text = [
    `${what}: ${issue.title}`,
    '',
    ...facts.map(([k, v]) => `${k}: ${v}`),
    '',
    'Query:',
    f.sql,
    '',
    issue.detail,
    ...(link ? ['', `Query report: ${link}`] : []),
    '',
  ].join('\n')
  const accent = f.change === 'regressed' ? '#c2410c' : '#b45309'
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f6f7f9;font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#111827">
<div style="max-width:640px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden">
<div style="border-top:4px solid ${accent};padding:20px 24px 8px">
<p style="margin:0 0 6px;font-size:13px;font-weight:600;color:${accent};text-transform:uppercase;letter-spacing:.04em">${escapeHtml(what)}</p>
<h1 style="margin:0;font-size:18px;line-height:1.4">${escapeHtml(issue.title)}</h1>
</div>
<table style="margin:12px 24px;border-collapse:collapse;font-size:14px">${facts
    .map(
      ([k, v]) =>
        `<tr><td style="padding:3px 16px 3px 0;color:#6b7280;white-space:nowrap;vertical-align:top">${escapeHtml(k)}</td><td style="padding:3px 0;${k === 'Code' ? 'font-family:ui-monospace,Menlo,Consolas,monospace;font-size:13px' : ''}">${escapeHtml(v)}</td></tr>`,
    )
    .join('')}</table>
<pre style="margin:0 24px;padding:12px 14px;background:#0f172a;color:#e2e8f0;border-radius:6px;font-size:13px;line-height:1.5;white-space:pre-wrap;word-break:break-word">${escapeHtml(f.sql)}</pre>
<p style="margin:14px 24px;font-size:14px;line-height:1.5">${escapeHtml(issue.detail)}</p>
${link ? `<p style="margin:0 24px 24px"><a href="${escapeHtml(link)}" style="display:inline-block;background:${accent};color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:9px 16px;border-radius:6px">Open the query report</a></p>` : '<div style="height:10px"></div>'}
</div></body></html>`
  return { from: smtp.from, to: smtp.recipients, subject, text, html }
}

export function testMail(projectName: string, smtp: Pick<SmtpConfig, 'from' | 'recipients' | 'host'>): Mail {
  const subject = `[${projectName}] QueryLens test email`
  const text = `This is a test email from QueryLens for ${projectName}, sent through ${smtp.host}.\n\nAlerts about slow queries will come from this address.\n`
  const html = `<!doctype html><html><body style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#111827;padding:24px"><p style="font-size:15px">This is a test email from QueryLens for <b>${escapeHtml(projectName)}</b>, sent through <code>${escapeHtml(smtp.host)}</code>.</p><p style="font-size:15px">Alerts about slow queries will come from this address.</p></body></html>`
  return { from: smtp.from, to: smtp.recipients, subject, text, html }
}
