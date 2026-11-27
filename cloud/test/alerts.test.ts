import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { Issue } from '../bindings/Issue.ts'
import { DEFAULT_RULES, DEFAULT_SMTP } from '../shared/alerts.ts'
import { mime } from '../worker/alerts/mime.ts'
import {
  type AlertFacts,
  AlertSettingsError,
  EMPTY_ALERTS,
  alertMail,
  cooledDown,
  matches,
  mergeAlerts,
  notReady,
  reportUrl,
} from '../worker/alerts/rules.ts'
import { type Dial, SmtpError, type SmtpServer, type SmtpSocket, base64, dataBlock, sendMail } from '../worker/alerts/smtp.ts'

// ───────────────────────────── a scripted SMTP server ─────────────────────────────

interface FakeOptions {
  extensions?: string[]
  /** Extensions after STARTTLS (default: the same, without STARTTLS). */
  tlsExtensions?: string[]
  auth?: 'ok' | 'fail'
  refuse?: string[]
  /** Reply to the end of DATA. */
  queued?: string
  /** Split replies into these many bytes per chunk (a server's replies arrive in pieces). */
  chunk?: number
  silent?: boolean
}

function fakeServer(o: FakeOptions = {}) {
  const extensions = o.extensions ?? ['PIPELINING', 'STARTTLS', 'AUTH PLAIN LOGIN']
  const tlsExtensions = o.tlsExtensions ?? extensions.filter((e) => e !== 'STARTTLS')
  const state = {
    commands: [] as string[],
    messages: [] as string[],
    dialed: null as null | { host: string; port: number; security: string },
    tls: false,
    closed: 0,
  }
  const encoder = new TextEncoder()
  let push: (s: string) => void = () => {}
  let inData = false
  let data: string[] = []
  let login: 'user' | 'pass' | null = null

  const reply = (s: string) => push(`${s}\r\n`)
  const onLine = (line: string) => {
    if (inData) {
      if (line === '.') {
        inData = false
        state.messages.push(data.join('\r\n'))
        data = []
        reply(o.queued ?? '250 2.0.0 Ok: queued as ABC123')
      } else data.push(line)
      return
    }
    state.commands.push(line)
    if (login === 'user') {
      login = 'pass'
      return reply('334 UGFzc3dvcmQ6')
    }
    if (login === 'pass') {
      login = null
      return reply(o.auth === 'fail' ? '535 5.7.8 Authentication credentials invalid' : '235 2.7.0 Accepted')
    }
    const verb = line.split(' ')[0].toUpperCase()
    if (verb === 'EHLO') {
      const ext = state.tls ? tlsExtensions : extensions
      return reply(['mail.test Hello', ...ext].map((l, i, all) => `250${i === all.length - 1 ? ' ' : '-'}${l}`).join('\r\n'))
    }
    if (verb === 'STARTTLS') return reply('220 2.0.0 Ready to start TLS')
    if (verb === 'AUTH') {
      if (line.startsWith('AUTH LOGIN')) {
        login = 'user'
        return reply('334 VXNlcm5hbWU6')
      }
      return reply(o.auth === 'fail' ? '535 5.7.8 Authentication credentials invalid' : '235 2.7.0 Accepted')
    }
    if (verb === 'MAIL') return reply('250 2.1.0 Ok')
    if (verb === 'RCPT') {
      const to = line.slice('RCPT TO:<'.length, -1)
      return reply(o.refuse?.includes(to) ? '550 5.1.1 No such user' : '250 2.1.5 Ok')
    }
    if (verb === 'DATA') {
      inData = true
      return reply('354 End data with <CR><LF>.<CR><LF>')
    }
    if (verb === 'QUIT') return reply('221 2.0.0 Bye')
    reply('502 5.5.2 Command not recognized')
  }

  const socket = (): SmtpSocket => {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const readable = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) })
    push = (s) => {
      if (o.silent) return
      const bytes = encoder.encode(s)
      const size = o.chunk ?? bytes.length
      for (let i = 0; i < bytes.length; i += size) controller.enqueue(bytes.slice(i, i + size))
    }
    let pending = ''
    const decoder = new TextDecoder()
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        pending += decoder.decode(chunk, { stream: true })
        for (let end = pending.indexOf('\r\n'); end >= 0; end = pending.indexOf('\r\n')) {
          const line = pending.slice(0, end)
          pending = pending.slice(end + 2)
          onLine(line)
        }
      },
    })
    return {
      readable,
      writable,
      startTls() {
        state.tls = true
        return socket()
      },
      async close() {
        state.closed++
      },
    }
  }

  const dial: Dial = (host, port, security) => {
    state.dialed = { host, port, security }
    if (security === 'tls') state.tls = true
    const s = socket()
    push('220 mail.test ESMTP ready\r\n')
    return s
  }
  return { dial, state }
}

const server = (patch: Partial<SmtpServer> = {}): SmtpServer => ({
  host: 'smtp.example.com',
  port: 587,
  security: 'starttls',
  username: 'alerts@example.com',
  password: 's3cret',
  hello: 'example.com',
  ...patch,
})

const message = { from: 'alerts@example.com', to: ['dev@example.com'], data: 'Subject: Hi\r\n\r\nHello\r\n' }

// ───────────────────────────── the SMTP dialogue ─────────────────────────────

test('STARTTLS, then EHLO again, AUTH PLAIN, one message, QUIT', async () => {
  const { dial, state } = fakeServer()
  const replies = await sendMail(dial, server(), [message])
  assert.deepEqual(replies, ['250 2.0.0 Ok: queued as ABC123'])
  assert.deepEqual(state.dialed, { host: 'smtp.example.com', port: 587, security: 'starttls' })
  assert.deepEqual(state.commands, [
    'EHLO example.com',
    'STARTTLS',
    'EHLO example.com',
    `AUTH PLAIN ${base64('\0alerts@example.com\0s3cret')}`,
    'MAIL FROM:<alerts@example.com>',
    'RCPT TO:<dev@example.com>',
    'DATA',
    'QUIT',
  ])
  assert.equal(state.tls, true)
  assert.deepEqual(state.messages, ['Subject: Hi\r\n\r\nHello'])
  assert.ok(state.closed >= 1, 'the socket is closed')
})

test('implicit TLS skips STARTTLS; AUTH LOGIN when PLAIN is not offered', async () => {
  const { dial, state } = fakeServer({ extensions: ['AUTH LOGIN'] })
  await sendMail(dial, server({ port: 465, security: 'tls' }), [message])
  assert.equal(state.dialed?.security, 'tls')
  assert.deepEqual(state.commands.slice(0, 4), ['EHLO example.com', 'AUTH LOGIN', base64('alerts@example.com'), base64('s3cret')])
  assert.ok(!state.commands.includes('STARTTLS'))
})

test('no username: no AUTH', async () => {
  const { dial, state } = fakeServer()
  await sendMail(dial, server({ username: '' }), [message])
  assert.ok(!state.commands.some((c) => c.startsWith('AUTH')))
})

test('replies split across chunks are put back together', async () => {
  const { dial } = fakeServer({ chunk: 3 })
  assert.deepEqual(await sendMail(dial, server(), [message]), ['250 2.0.0 Ok: queued as ABC123'])
})

test('a refused login fails at AUTH with the server’s own reply', async () => {
  const { dial, state } = fakeServer({ auth: 'fail' })
  await assert.rejects(sendMail(dial, server(), [message]), (e: unknown) => {
    assert.ok(e instanceof SmtpError)
    assert.equal(e.step, 'AUTH')
    assert.equal(e.reply, '535 5.7.8 Authentication credentials invalid')
    assert.equal(e.sent, 0)
    return true
  })
  assert.ok(!state.commands.some((c) => c.startsWith('MAIL')), 'nothing sent after a failed login')
})

test('STARTTLS asked for but not offered: no AUTH in the clear', async () => {
  const { dial, state } = fakeServer({ extensions: ['AUTH PLAIN'] })
  await assert.rejects(sendMail(dial, server(), [message]), (e: unknown) => e instanceof SmtpError && e.step === 'STARTTLS')
  assert.deepEqual(state.commands, ['EHLO example.com'])
})

test('port 25 is refused before connecting', async () => {
  const { dial, state } = fakeServer()
  await assert.rejects(sendMail(dial, server({ port: 25 }), [message]), /port 25/)
  assert.equal(state.dialed, null)
})

test('a silent server times out', async () => {
  const { dial } = fakeServer({ silent: true })
  await assert.rejects(sendMail(dial, server(), [message], 50), (e: unknown) => e instanceof SmtpError && e.step === 'connect' && /No reply/.test(e.reply))
})

test('one refused recipient: the others still get it; all refused: an error', async () => {
  const two = { ...message, to: ['gone@example.com', 'dev@example.com'] }
  const partial = fakeServer({ refuse: ['gone@example.com'] })
  const [reply] = await sendMail(partial.dial, server(), [two])
  assert.match(reply, /^250 .*refused gone@example.com: 550/)
  const none = fakeServer({ refuse: ['dev@example.com'] })
  await assert.rejects(sendMail(none.dial, server(), [message]), (e: unknown) => e instanceof SmtpError && e.step === 'RCPT TO')
})

test('several messages in one session; a failure says how many went out', async () => {
  const { dial, state } = fakeServer()
  const replies = await sendMail(dial, server(), [message, { ...message, to: ['ops@example.com'] }])
  assert.equal(replies.length, 2)
  assert.equal(state.messages.length, 2)
  assert.equal(state.commands.filter((c) => c === 'EHLO example.com').length, 2, 'one session')

  const second = fakeServer({ refuse: ['ops@example.com'] })
  await assert.rejects(sendMail(second.dial, server(), [message, { ...message, to: ['ops@example.com'] }]), (e: unknown) => e instanceof SmtpError && e.sent === 1)
})

test('DATA is dot-stuffed with CRLF line ends', () => {
  assert.equal(dataBlock('a\n.b\n..c\n'), 'a\r\n..b\r\n...c\r\n.\r\n')
  assert.equal(dataBlock('x'), 'x\r\n.\r\n')
})

test('a MIME message: encoded subject, no header injection, base64 parts', () => {
  const raw = mime(
    { from: 'a@example.com', to: ['b@example.com'], subject: 'Slow: café\r\nBcc: evil@example.com', text: 'hé', html: '<p>hé</p>', date: new Date(Date.UTC(2026, 10, 27)) },
    'B',
  )
  const [head] = raw.split('\r\n\r\n')
  assert.ok(!/^Bcc:/m.test(head), 'a line break in the subject is not a new header')
  assert.match(head, /^Subject: =\?UTF-8\?B\?/m)
  assert.match(head, /^Content-Type: multipart\/alternative; boundary="B"$/m)
  assert.match(raw, /--B\r\nContent-Type: text\/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\naMOp\r\n/)
  assert.ok(raw.endsWith('--B--\r\n'))
})

// ───────────────────────────── rules ─────────────────────────────

const issue = (patch: Partial<Issue> = {}): Issue => ({
  id: 7,
  backend: 'aaaaaaaa',
  environment: 'production',
  kind: 'slow_query',
  severity: 'medium',
  title: 'Slow SELECT on orders',
  detail: 'Took 812 ms; the limit is 100 ms.',
  culprit: 'src/orders.ts:42',
  transaction: 'GET /orders',
  status: 'unresolved',
  regressed: false,
  timesSeen: 3,
  occurrences: 3,
  impactMs: 2400,
  firstSeen: '2026-11-27T09:00:00.000Z',
  lastSeen: '2026-11-27T10:15:30.000Z',
  firstRelease: null,
  lastRelease: 'v1.2.0',
  ...patch,
})

const on = { ...DEFAULT_RULES, enabled: true }

test('matches new and regressed slow queries by default, once enabled', () => {
  assert.equal(matches(DEFAULT_RULES, issue(), 'new'), false, 'off until enabled')
  assert.equal(matches(on, issue(), 'new'), true)
  assert.equal(matches(on, issue(), 'regressed'), true)
  assert.equal(matches(on, issue({ kind: 'n_plus_one' }), 'new'), false, 'not a kind asked for')
  assert.equal(matches({ ...on, kinds: ['slow_query', 'n_plus_one'] }, issue({ kind: 'n_plus_one' }), 'new'), true)
})

test('minimum severity, and new or regressed on their own', () => {
  const high = { ...on, minSeverity: 'high' as const }
  assert.equal(matches(high, issue({ severity: 'medium' }), 'new'), false)
  assert.equal(matches(high, issue({ severity: 'high' }), 'new'), true)
  assert.equal(matches({ ...on, onNew: false }, issue(), 'new'), false)
  assert.equal(matches({ ...on, onNew: false }, issue(), 'regressed'), true)
  assert.equal(matches({ ...on, onRegressed: false }, issue(), 'regressed'), false)
})

test('cooldown: one email per issue per period', () => {
  const now = Date.UTC(2026, 10, 27, 12)
  assert.equal(cooledDown(null, now, 60), true, 'never sent')
  assert.equal(cooledDown(now - 59 * 60_000, now, 60), false)
  assert.equal(cooledDown(now - 60 * 60_000, now, 60), true)
})

test('settings are checked and cleaned', () => {
  const next = mergeAlerts(EMPTY_ALERTS, {
    smtp: { host: ' SMTP.Example.com ', port: 465, security: 'tls', from: 'alerts@example.com', recipients: 'a@example.com, b@example.com; a@example.com' as unknown as string[] },
    rules: { enabled: true, kinds: ['slow_query', 'bogus' as never], cooldownMinutes: 0 },
  })
  assert.equal(next.smtp.host, 'smtp.example.com')
  assert.deepEqual(next.smtp.recipients, ['a@example.com', 'b@example.com'])
  assert.deepEqual(next.rules.kinds, ['slow_query'])
  assert.equal(next.rules.cooldownMinutes, 1)
  assert.throws(() => mergeAlerts(EMPTY_ALERTS, { smtp: { port: 25 } }), AlertSettingsError)
  assert.throws(() => mergeAlerts(EMPTY_ALERTS, { smtp: { host: 'smtp.example.com/x' } }), AlertSettingsError)
  assert.throws(() => mergeAlerts(EMPTY_ALERTS, { smtp: { recipients: ['not an address'] } }), AlertSettingsError)
  assert.throws(() => mergeAlerts(EMPTY_ALERTS, { smtp: { security: 'none' as never } }), AlertSettingsError)
  assert.deepEqual(mergeAlerts(EMPTY_ALERTS, null as never), EMPTY_ALERTS)
})

test('what is missing before sending', () => {
  const smtp = { ...DEFAULT_SMTP, host: 'smtp.example.com', from: 'a@example.com', recipients: ['b@example.com'] }
  assert.equal(notReady(smtp, false), null)
  assert.match(notReady({ ...smtp, username: 'u' }, false) ?? '', /password/)
  assert.match(notReady({ ...smtp, recipients: [] }, true) ?? '', /recipient/)
})

test('the alert email: title, query, line of code, times and a link to the query report', () => {
  const facts: AlertFacts = {
    project: { id: 'abcdef012345', name: 'Shop' },
    backend: 'orders',
    issue: issue(),
    change: 'regressed',
    sql: 'SELECT * FROM orders WHERE customer_id = ? <script>',
    durationMs: 812,
    report: { request: 41, seq: 3 },
    dashboardUrl: 'https://ql.example.com',
  }
  assert.equal(reportUrl(facts), 'https://ql.example.com/queries/abcdef012345/41/3')
  const mail = alertMail(facts, { from: 'a@example.com', recipients: ['b@example.com'] })
  assert.match(mail.subject, /^\[Shop\] Regressed .*: Slow SELECT on orders$/)
  for (const part of ['Slow SELECT on orders', 'src/orders.ts:42', 'SELECT * FROM orders WHERE customer_id = ?', '2026-11-27 09:00 UTC', '2026-11-27 10:15 UTC', 'https://ql.example.com/queries/abcdef012345/41/3']) {
    assert.ok(mail.text.includes(part), `text has ${part}`)
  }
  assert.ok(mail.html.includes('&lt;script&gt;') && !mail.html.includes('<script>'), 'HTML is escaped')
  assert.equal(reportUrl({ ...facts, dashboardUrl: null }), null)
})
