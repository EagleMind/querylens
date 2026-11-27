// An email as SMTP's DATA carries it: headers, and a plain-text and an HTML part. Bodies are
// base64 (no line-length or 8-bit worries); header values lose any line break (no injection)
// and are encoded words when not ASCII.

export interface Mail {
  from: string
  to: string[]
  subject: string
  text: string
  html: string
  /** Defaults to now. */
  date?: Date
}

function oneLine(s: string): string {
  return s.replace(/[\r\n]+/g, ' ').trim()
}

function utf8Base64(text: string): string {
  let bin = ''
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b)
  return btoa(bin)
}

/** RFC 2047 encoded words for a header value that isn't plain ASCII. */
export function headerText(value: string): string {
  const clean = oneLine(value)
  if (/^[\x20-\x7e]*$/.test(clean)) return clean
  const chars = [...clean]
  const words: string[] = []
  for (let i = 0; i < chars.length; i += 20) words.push(`=?UTF-8?B?${utf8Base64(chars.slice(i, i + 20).join(''))}?=`)
  return words.join('\r\n ')
}

function wrapped(b64: string): string {
  return b64.match(/.{1,76}/g)?.join('\r\n') ?? ''
}

export function mime(m: Mail, boundary = `ql-${crypto.randomUUID()}`): string {
  const domain = m.from.split('@')[1] ?? 'querylens'
  const headers = [
    `From: ${oneLine(m.from)}`,
    `To: ${m.to.map(oneLine).join(', ')}`,
    `Subject: ${headerText(m.subject)}`,
    `Date: ${(m.date ?? new Date()).toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${crypto.randomUUID()}@${oneLine(domain)}>`,
    'MIME-Version: 1.0',
    'X-Mailer: QueryLens',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ]
  const part = (type: string, body: string) =>
    [`--${boundary}`, `Content-Type: ${type}; charset=utf-8`, 'Content-Transfer-Encoding: base64', '', wrapped(utf8Base64(body))].join('\r\n')
  return [...headers, '', part('text/plain', m.text), part('text/html', m.html), `--${boundary}--`, ''].join('\r\n')
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c)
}
