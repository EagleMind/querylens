// The Worker's SMTP sockets: `cloudflare:sockets`, TLS from the start or upgraded by STARTTLS.
import { connect } from 'cloudflare:sockets'

import type { Dial, SmtpSocket } from './smtp'

function wrap(socket: Socket, host: string): SmtpSocket {
  return {
    readable: socket.readable,
    writable: socket.writable,
    opened: socket.opened,
    startTls: () => wrap(socket.startTls({ expectedServerHostname: host }), host),
    close: () => socket.close(),
  }
}

export const dial: Dial = (host, port, security) =>
  wrap(connect({ hostname: host, port }, { secureTransport: security === 'tls' ? 'on' : 'starttls', allowHalfOpen: false }), host)
