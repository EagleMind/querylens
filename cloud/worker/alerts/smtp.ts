// A small SMTP client: EHLO, STARTTLS, AUTH PLAIN or LOGIN, then MAIL FROM, RCPT TO and DATA
// for each message, and QUIT. It talks to a socket it's given (`Dial`), so the Worker hands it
// `cloudflare:sockets` (socket.ts) and the tests a scripted server.
//
// Only encrypted connections: TLS from the start (port 465) or STARTTLS (port 587), never
// AUTH in the clear. Workers can't open port 25.
import type { SmtpSecurity } from '../../shared/alerts.ts'

export interface SmtpSocket {
  readonly readable: ReadableStream<Uint8Array>
  readonly writable: WritableStream<Uint8Array>
  /** Settles once connected; rejects with why not (DNS, refused, TLS). */
  readonly opened?: Promise<unknown>
  /** The same connection over TLS; this socket is unusable afterwards. */
  startTls(): SmtpSocket
  close(): Promise<void>
}

export type Dial = (host: string, port: number, security: SmtpSecurity) => SmtpSocket

export interface SmtpServer {
  host: string
  port: number
  security: SmtpSecurity
  username: string
  password: string
  /** Our name in EHLO. */
  hello: string
}

export interface Envelope {
  from: string
  to: string[]
  /** The whole message, headers and body (see mime.ts). */
  data: string
}

/** Why sending stopped: the step, and the server's reply or what went wrong. */
export class SmtpError extends Error {
  readonly step: string
  readonly reply: string
  /** Messages fully sent before it stopped. */
  readonly sent: number

  constructor(step: string, reply: string, sent = 0) {
    super(`${step}: ${reply}`)
    this.step = step
    this.reply = reply
    this.sent = sent
  }
}

export const BLOCKED_PORT = 25
const TIMEOUT_MS = 15_000

interface Reply {
  code: number
  lines: string[]
}

function show(r: Reply): string {
  return `${r.code} ${r.lines.join(' ')}`.trim()
}

/** Base64 of the UTF-8 bytes. */
export function base64(text: string): string {
  let bin = ''
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b)
  return btoa(bin)
}

/** CRLF line ends, dot-stuffed, ending in the terminating `.` line. */
export function dataBlock(data: string): string {
  const lines = data.replace(/\r?\n/g, '\r\n').replace(/\r\n$/, '').split('\r\n')
  return `${lines.map((l) => (l.startsWith('.') ? `.${l}` : l)).join('\r\n')}\r\n.\r\n`
}

class Session {
  private reader!: ReadableStreamDefaultReader<Uint8Array>
  private writer!: WritableStreamDefaultWriter<Uint8Array>
  private buffer = ''
  private decoder = new TextDecoder()
  private readonly encoder = new TextEncoder()
  step = 'connect'

  private socket: SmtpSocket
  private readonly timeoutMs: number

  constructor(socket: SmtpSocket, timeoutMs: number) {
    this.socket = socket
    this.timeoutMs = timeoutMs
    this.attach()
  }

  private attach() {
    this.reader = this.socket.readable.getReader()
    this.writer = this.socket.writable.getWriter()
    this.decoder = new TextDecoder()
  }

  private async read(): Promise<Uint8Array | null> {
    let timer: ReturnType<typeof setTimeout> | null = null
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new SmtpError(this.step, `No reply within ${this.timeoutMs / 1000} s.`)), this.timeoutMs)
    })
    try {
      const { done, value } = await Promise.race([this.reader.read(), timeout])
      return done ? null : (value ?? null)
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  private async line(): Promise<string> {
    for (;;) {
      const end = this.buffer.indexOf('\n')
      if (end >= 0) {
        const line = this.buffer.slice(0, end).replace(/\r$/, '')
        this.buffer = this.buffer.slice(end + 1)
        return line
      }
      if (this.buffer.length > 64 * 1024) throw new SmtpError(this.step, 'The server sent a line too long to be SMTP.')
      const chunk = await this.read()
      if (!chunk) throw new SmtpError(this.step, 'The server closed the connection.')
      this.buffer += this.decoder.decode(chunk, { stream: true })
    }
  }

  async reply(): Promise<Reply> {
    const lines: string[] = []
    for (;;) {
      const line = await this.line()
      const code = Number(line.slice(0, 3))
      if (!/^\d{3}([ -]|$)/.test(line)) throw new SmtpError(this.step, `Not an SMTP reply: ${line.slice(0, 200)}`)
      lines.push(line.slice(4))
      if (line[3] !== '-') return { code, lines }
    }
  }

  async write(text: string) {
    await this.writer.write(this.encoder.encode(text))
  }

  /** Send a command and read its reply; anything but `expect` (a reply class like 2, or a code) fails the step. */
  async command(step: string, text: string, expect: number[]): Promise<Reply> {
    this.step = step
    await this.write(`${text}\r\n`)
    return this.expect(await this.reply(), expect)
  }

  expect(r: Reply, expect: number[]): Reply {
    const ok = expect.some((e) => (e < 10 ? Math.floor(r.code / 100) === e : r.code === e))
    if (!ok) throw new SmtpError(this.step, show(r))
    return r
  }

  upgrade() {
    if (this.buffer) throw new SmtpError(this.step, 'The server sent data before TLS started.')
    this.reader.releaseLock()
    this.writer.releaseLock()
    this.socket = this.socket.startTls()
    this.attach()
  }

  async close() {
    try {
      await this.socket.close()
    } catch {
      // Already closed.
    }
  }
}

/** EHLO's extensions, upper-cased: `STARTTLS`, `AUTH PLAIN LOGIN`, … */
function extensions(r: Reply): string[] {
  return r.lines.slice(1).map((l) => l.toUpperCase().trim())
}

function authMechanisms(ext: string[]): string[] {
  const line = ext.find((e) => e.startsWith('AUTH ') || e.startsWith('AUTH='))
  return line ? line.slice(5).split(/\s+/) : []
}

async function authenticate(s: Session, ext: string[], user: string, password: string) {
  const mechanisms = authMechanisms(ext)
  s.step = 'AUTH'
  if (mechanisms.includes('PLAIN')) {
    await s.command('AUTH', `AUTH PLAIN ${base64(`\0${user}\0${password}`)}`, [235])
  } else if (mechanisms.includes('LOGIN')) {
    await s.command('AUTH', 'AUTH LOGIN', [334])
    await s.command('AUTH', base64(user), [334])
    await s.command('AUTH', base64(password), [235])
  } else {
    throw new SmtpError('AUTH', mechanisms.length ? `The server offers AUTH ${mechanisms.join(' ')}, not PLAIN or LOGIN.` : 'The server offers no AUTH.')
  }
}

/**
 * Send `messages` in one session. Resolves with the server's reply to each message's DATA
 * (e.g. `250 2.0.0 Ok: queued as …`); rejects with an `SmtpError` naming the step that failed.
 */
export async function sendMail(dial: Dial, server: SmtpServer, messages: Envelope[], timeoutMs = TIMEOUT_MS): Promise<string[]> {
  if (server.port === BLOCKED_PORT) throw new SmtpError('connect', 'Workers can’t connect on port 25: use 587 (STARTTLS) or 465 (TLS).')
  let s: Session
  const where = `${server.host}:${server.port}`
  try {
    const socket = dial(server.host, server.port, server.security)
    s = new Session(socket, timeoutMs)
    if (socket.opened) {
      try {
        let timer: ReturnType<typeof setTimeout> | null = null
        const late = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs / 1000} s`)), timeoutMs)
        })
        await Promise.race([socket.opened, late]).finally(() => timer !== null && clearTimeout(timer))
      } catch (e) {
        await s.close()
        throw e
      }
    }
  } catch (e) {
    throw new SmtpError('connect', `Couldn’t connect to ${where}: ${e instanceof Error ? e.message : String(e)}`)
  }
  const replies: string[] = []
  try {
    s.step = 'connect'
    s.expect(await s.reply(), [220])
    let ext = extensions(await s.command('EHLO', `EHLO ${server.hello}`, [250]))
    if (server.security === 'starttls') {
      if (!ext.includes('STARTTLS')) throw new SmtpError('STARTTLS', 'The server doesn’t offer STARTTLS: use TLS (port 465), or check the port.')
      await s.command('STARTTLS', 'STARTTLS', [220])
      s.upgrade()
      ext = extensions(await s.command('EHLO', `EHLO ${server.hello}`, [250]))
    }
    if (server.username) await authenticate(s, ext, server.username, server.password)
    for (const m of messages) {
      await s.command('MAIL FROM', `MAIL FROM:<${m.from}>`, [2])
      let accepted = 0
      let refused = ''
      for (const to of m.to) {
        s.step = 'RCPT TO'
        await s.write(`RCPT TO:<${to}>\r\n`)
        const r = await s.reply()
        if (Math.floor(r.code / 100) === 2) accepted++
        else refused = `${to}: ${show(r)}`
      }
      if (accepted === 0) throw new SmtpError('RCPT TO', refused || 'No recipients.', replies.length)
      await s.command('DATA', 'DATA', [354])
      s.step = 'DATA'
      await s.write(dataBlock(m.data))
      const done = show(s.expect(await s.reply(), [2]))
      replies.push(refused ? `${done} (refused ${refused})` : done)
    }
    try {
      await s.command('QUIT', 'QUIT', [2])
    } catch {
      // Everything was sent; a server that hangs up early is fine.
    }
    return replies
  } catch (e) {
    if (e instanceof SmtpError) throw e.sent === replies.length ? e : new SmtpError(e.step, e.reply, replies.length)
    throw new SmtpError(s.step, e instanceof Error ? e.message : String(e), replies.length)
  } finally {
    await s.close()
  }
}
