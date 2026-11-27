// Email alerts: a project's own SMTP server and the rules for what it's told about. Dashboard
// only: none of it goes to the SDKs (their `ProjectSettings`), and the SMTP password never
// leaves the project's Durable Object; the dashboard only learns whether one is set.
import type { FindingKind } from '../bindings/FindingKind'
import type { SuggestionSeverity } from '../bindings/SuggestionSeverity'

/** `starttls`: plain connection upgraded with STARTTLS (port 587). `tls`: TLS from the start (port 465). */
export type SmtpSecurity = 'starttls' | 'tls'

export interface SmtpConfig {
  host: string
  port: number
  security: SmtpSecurity
  /** Empty: no AUTH. */
  username: string
  from: string
  recipients: string[]
}

export interface AlertRules {
  enabled: boolean
  /** The issue kinds emailed about. */
  kinds: FindingKind[]
  /** Issues below this severity are not emailed about. */
  minSeverity: SuggestionSeverity
  onNew: boolean
  onRegressed: boolean
  /** The same issue is emailed about at most once per this many minutes. */
  cooldownMinutes: number
}

/** The last email sent (or tried), alert or test. */
export interface AlertDelivery {
  at: string
  ok: boolean
  /** The SMTP server's final reply, or why it failed. */
  reply: string
  subject: string
}

/** What the dashboard reads. */
export interface EmailAlerts {
  smtp: SmtpConfig
  passwordSet: boolean
  rules: AlertRules
  last: AlertDelivery | null
}

/** What the dashboard saves. `password`: absent keeps the stored one, `''` clears it. */
export interface EmailAlertsUpdate {
  smtp?: Partial<SmtpConfig>
  password?: string
  rules?: Partial<AlertRules>
}

/** A test email's outcome: the server's own words either way. */
export interface TestEmailReply {
  ok: boolean
  reply: string
}

export const DEFAULT_SMTP: SmtpConfig = { host: '', port: 587, security: 'starttls', username: '', from: '', recipients: [] }

export const DEFAULT_RULES: AlertRules = {
  enabled: false,
  kinds: ['slow_query'],
  minSeverity: 'low',
  onNew: true,
  onRegressed: true,
  cooldownMinutes: 60,
}
