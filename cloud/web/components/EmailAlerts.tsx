// The project page's email alerts: the project's own SMTP server, which issues to email about,
// and a test email that shows the server's actual reply. The password is write-only: the page
// only knows whether one is saved.
import { CheckIcon, MailIcon, SendIcon, XIcon } from 'lucide-react'
import { type FormEvent, type ReactNode, useState } from 'react'

import type { FindingKind } from '../../bindings/FindingKind'
import type { SuggestionSeverity } from '../../bindings/SuggestionSeverity'
import type { AlertDelivery, EmailAlerts, SmtpSecurity, TestEmailReply } from '../../shared/alerts'
import { FINDING_KINDS } from '../../shared/labels'
import { ErrorNote } from '@/components/common'
import { useChange } from '@/components/editing'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { api } from '@/lib/api'
import { fmtRelative } from '@/lib/format'
import { useAsync } from '@/lib/useAsync'
import { cn } from '@/lib/utils'

const PORTS: Record<SmtpSecurity, number> = { starttls: 587, tls: 465 }
const SEVERITIES: [SuggestionSeverity, string][] = [
  ['low', 'any'],
  ['medium', 'medium or high'],
  ['high', 'high'],
]

interface Draft {
  host: string
  port: string
  security: SmtpSecurity
  username: string
  /** `null`: keep the saved password; `''`: clear it. */
  password: string | null
  from: string
  recipients: string
  enabled: boolean
  kinds: FindingKind[]
  minSeverity: SuggestionSeverity
  onNew: boolean
  onRegressed: boolean
  cooldownMinutes: string
}

function draftOf(a: EmailAlerts): Draft {
  return {
    host: a.smtp.host,
    port: String(a.smtp.port),
    security: a.smtp.security,
    username: a.smtp.username,
    password: null,
    from: a.smtp.from,
    recipients: a.smtp.recipients.join(', '),
    enabled: a.rules.enabled,
    kinds: a.rules.kinds,
    minSeverity: a.rules.minSeverity,
    onNew: a.rules.onNew,
    onRegressed: a.rules.onRegressed,
    cooldownMinutes: String(a.rules.cooldownMinutes),
  }
}

function Field({ id, label, className, children }: { id: string; label: string; className?: string; children: ReactNode }) {
  return (
    <div className={cn('grid grid-cols-1 content-start gap-1.5', className)}>
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  )
}

/** The server's reply to a test email, or to the last alert. */
function Reply({ ok, title, reply }: { ok: boolean; title: string; reply: string }) {
  return (
    <div
      role="status"
      className={cn(
        'grid grid-cols-[auto_minmax(0,1fr)] gap-x-2.5 gap-y-1 rounded-md border px-3 py-2.5 text-sm',
        ok ? 'border-success/35 bg-success/[0.06]' : 'border-destructive/40 bg-destructive/[0.06]',
      )}
    >
      {ok ? <CheckIcon className="mt-0.5 size-4 text-success" /> : <XIcon className="mt-0.5 size-4 text-destructive" />}
      <p className="font-medium">{title}</p>
      <code className="col-start-2 font-mono text-[12.5px] break-words">{reply}</code>
    </div>
  )
}

function lastTitle(last: AlertDelivery): string {
  return `${last.ok ? 'Sent' : 'Failed'} ${fmtRelative(last.at)}: ${last.subject}`
}

function AlertsForm({ projectId, saved, onSaved }: { projectId: string; saved: EmailAlerts; onSaved: (a: EmailAlerts) => void }) {
  const [draft, setDraft] = useState(() => draftOf(saved))
  const [test, setTest] = useState<TestEmailReply | null>(null)
  const { busy, error, run } = useChange()
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((d) => ({ ...d, [key]: value }))
  const dirty = JSON.stringify(draft) !== JSON.stringify(draftOf(saved))

  const save = async () => {
    const next = await api.saveEmailAlerts(projectId, {
      smtp: {
        host: draft.host,
        port: Number(draft.port),
        security: draft.security,
        username: draft.username,
        from: draft.from,
        recipients: draft.recipients.split(/[\s,;]+/).filter(Boolean),
      },
      ...(draft.password === null ? {} : { password: draft.password }),
      rules: {
        enabled: draft.enabled,
        kinds: draft.kinds,
        minSeverity: draft.minSeverity,
        onNew: draft.onNew,
        onRegressed: draft.onRegressed,
        cooldownMinutes: Number(draft.cooldownMinutes),
      },
    })
    onSaved(next)
    setDraft(draftOf(next))
    return next
  }
  const submit = (e: FormEvent) => {
    e.preventDefault()
    void run(async () => {
      setTest(null)
      await save()
    })
  }
  const sendTest = () =>
    run(async () => {
      setTest(null)
      if (dirty) await save()
      setTest(await api.testEmail(projectId))
      onSaved(await api.emailAlerts(projectId))
    })
  const setSecurity = (security: SmtpSecurity) =>
    setDraft((d) => ({ ...d, security, port: d.port === String(PORTS[d.security]) || !d.port ? String(PORTS[security]) : d.port }))
  const toggleKind = (kind: FindingKind, on: boolean) =>
    set('kinds', on ? [...draft.kinds, kind] : draft.kinds.filter((k) => k !== kind))

  const line = 'leading-9 text-[15px]'
  const passwordPlaceholder = saved.passwordSet && draft.password === null ? '••••••••  saved' : ''

  return (
    <form onSubmit={submit} className="overflow-hidden rounded-lg border bg-card">
      <label
        htmlFor="alerts-enabled"
        className={cn('flex cursor-pointer items-center gap-3 border-b px-4 py-3.5 sm:px-5', draft.enabled ? 'bg-primary/[0.05]' : 'bg-muted/30')}
      >
        <Checkbox id="alerts-enabled" checked={draft.enabled} onCheckedChange={(v) => set('enabled', v === true)} />
        <MailIcon className={cn('size-4', draft.enabled ? 'text-primary' : 'text-muted-foreground')} />
        <span className="text-[15px] font-medium">Send alert emails</span>
        <span className={cn('ml-auto rounded px-1.5 py-px text-xs font-medium', draft.enabled ? 'bg-primary/15 text-primary' : 'bg-muted text-muted-foreground')}>
          {draft.enabled ? 'On' : 'Off'}
        </span>
      </label>

      <div className="grid grid-cols-1 gap-4 px-4 py-4 sm:grid-cols-6 sm:px-5">
        <Field id="smtp-host" label="SMTP host" className="sm:col-span-3">
          <Input id="smtp-host" value={draft.host} onChange={(e) => set('host', e.target.value)} placeholder="smtp.example.com" autoComplete="off" />
        </Field>
        <Field id="smtp-security" label="Security" className="sm:col-span-2">
          <Select value={draft.security} onValueChange={(v) => setSecurity(v as SmtpSecurity)}>
            <SelectTrigger id="smtp-security" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="starttls">STARTTLS</SelectItem>
              <SelectItem value="tls">TLS</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        <Field id="smtp-port" label="Port" className="sm:col-span-1">
          <Input id="smtp-port" type="number" inputMode="numeric" min={1} max={65535} value={draft.port} onChange={(e) => set('port', e.target.value)} className="tabular" />
        </Field>
        <Field id="smtp-username" label="Username" className="sm:col-span-3">
          <Input id="smtp-username" value={draft.username} onChange={(e) => set('username', e.target.value)} autoComplete="off" />
        </Field>
        <Field id="smtp-password" label="Password" className="sm:col-span-3">
          <div className="flex gap-2">
            <Input
              id="smtp-password"
              type="password"
              value={draft.password ?? ''}
              onChange={(e) => set('password', e.target.value)}
              placeholder={passwordPlaceholder}
              autoComplete="new-password"
            />
            {saved.passwordSet && draft.password === null && (
              <Button type="button" variant="ghost" size="sm" className="h-9 text-muted-foreground" onClick={() => set('password', '')}>
                Clear
              </Button>
            )}
          </div>
        </Field>
        <Field id="smtp-from" label="From" className="sm:col-span-3">
          <Input id="smtp-from" type="email" value={draft.from} onChange={(e) => set('from', e.target.value)} placeholder="querylens@example.com" />
        </Field>
        <Field id="smtp-to" label="To" className="sm:col-span-3">
          <Input id="smtp-to" value={draft.recipients} onChange={(e) => set('recipients', e.target.value)} placeholder="dev@example.com, ops@example.com" />
        </Field>
      </div>

      <div className="grid grid-cols-1 gap-2 border-t px-4 py-4 sm:px-5">
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Issue kinds emailed about">
          {(Object.keys(FINDING_KINDS) as FindingKind[]).map((kind) => {
            const on = draft.kinds.includes(kind)
            return (
              <button
                key={kind}
                type="button"
                aria-pressed={on}
                onClick={() => toggleKind(kind, !on)}
                className={cn(
                  'rounded-full border px-2.5 py-1 text-[13px] transition-colors',
                  on ? 'border-primary/40 bg-primary/10 font-medium text-primary' : 'text-muted-foreground hover:bg-muted',
                )}
              >
                {FINDING_KINDS[kind]}
              </button>
            )
          })}
        </div>
        <p className={line}>
          Email about issues of
          <Select value={draft.minSeverity} onValueChange={(v) => set('minSeverity', v as SuggestionSeverity)}>
            <SelectTrigger size="sm" aria-label="Minimum severity" className="mx-1 inline-flex font-medium text-primary">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SEVERITIES.map(([value, label]) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          severity when they’re
          <label className="mx-1.5 inline-flex cursor-pointer items-center gap-1.5 align-middle">
            <Checkbox checked={draft.onNew} onCheckedChange={(v) => set('onNew', v === true)} /> new
          </label>
          or
          <label className="ml-1.5 inline-flex cursor-pointer items-center gap-1.5 align-middle">
            <Checkbox checked={draft.onRegressed} onCheckedChange={(v) => set('onRegressed', v === true)} /> regressed.
          </label>
        </p>
        <p className={line}>
          The same issue is emailed about at most every
          <Input
            type="number"
            inputMode="numeric"
            min={1}
            value={draft.cooldownMinutes}
            onChange={(e) => set('cooldownMinutes', e.target.value)}
            aria-label="Minutes between two emails about the same issue"
            className="mx-1 inline-flex h-7 w-[5.5rem] px-2 text-right font-medium tabular text-primary"
          />
          minutes.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-3 border-t bg-muted/30 px-4 py-4 sm:px-5">
        <ErrorNote error={error} />
        {test ? (
          <Reply ok={test.ok} title={test.ok ? 'Test email accepted' : 'Test email failed'} reply={test.reply} />
        ) : (
          saved.last && <Reply ok={saved.last.ok} title={lastTitle(saved.last)} reply={saved.last.reply} />
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {dirty && (
            <Button type="button" variant="outline" size="sm" onClick={() => setDraft(draftOf(saved))}>
              Discard
            </Button>
          )}
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={sendTest}>
            <SendIcon /> {dirty ? 'Save and send test email' : 'Send test email'}
          </Button>
          <Button type="submit" size="sm" disabled={busy || !dirty}>
            Save alerts
          </Button>
        </div>
      </div>
    </form>
  )
}

export function EmailAlertsSection({ projectId }: { projectId: string }) {
  const [saved, setSaved] = useState<EmailAlerts | null>(null)
  const loaded = useAsync(() => api.emailAlerts(projectId), [projectId])
  const current = saved ?? loaded.data
  if (loaded.error && !current) return <ErrorNote error={loaded.error} />
  if (!current) return <Skeleton className="h-96 w-full rounded-lg" />
  return <AlertsForm projectId={projectId} saved={current} onSaved={setSaved} />
}
