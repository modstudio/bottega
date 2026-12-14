import type { Socket } from 'node:net'
import {
  decideRunLoopbackConnection,
  forwardStdioToLoopback,
  openRunLoopbackSocket,
  runLoopbackProxyConnectOptions,
  type RunLoopbackConnection,
} from '../loopback/run-loopback.ts'
import { askAuthPreamble } from './ask-loopback-auth.ts'

const ASK_URL_REFUSAL = 'BOTTEGA_ASK_URL must name a tcp://127.0.0.1:<port> endpoint'
const HANDSHAKE_REMEDY = 'Re-dispatch the run from current main.'

export const askProxyConnectOptions = runLoopbackProxyConnectOptions

export type AskLoopbackConnection =
  | Extract<RunLoopbackConnection, { kind: 'direct' }>
  | { kind: 'tunnel'; askHost: '127.0.0.1'; askPort: number; proxy: string }

export function requireAskRunToken(token: string | undefined): string {
  if (!token) throw new Error('BOTTEGA_RUN_TOKEN is required for the ask loopback')
  return token
}

export function askHandshakeClosedError(): Error {
  return new Error(`Ask loopback closed before accepting the handshake. ${HANDSHAKE_REMEDY}`)
}

function askProxyConnectError(host: string, port: string, status: number | undefined): Error {
  return new Error(
    `Ask proxy CONNECT through ${host}:${port} failed with status ${String(status ?? 'unknown')}`,
  )
}

export function decideAskLoopbackConnection(input: {
  platform: NodeJS.Platform
  askUrl: string
  HTTP_PROXY?: string
  http_proxy?: string
}): AskLoopbackConnection {
  const connection = decideRunLoopbackConnection({
    platform: input.platform,
    urlValue: input.askUrl,
    endpointName: 'BOTTEGA_ASK_URL',
    endpointRefusal: ASK_URL_REFUSAL,
    HTTP_PROXY: input.HTTP_PROXY,
    http_proxy: input.http_proxy,
  })
  return connection.kind === 'direct'
    ? connection
    : {
        kind: 'tunnel',
        askHost: connection.loopbackHost,
        askPort: connection.loopbackPort,
        proxy: connection.proxy,
      }
}

export function openAskLoopbackSocket(connection: AskLoopbackConnection): Promise<Socket> {
  return openRunLoopbackSocket(
    connection.kind === 'direct'
      ? connection
      : {
          kind: 'tunnel',
          loopbackHost: connection.askHost,
          loopbackPort: connection.askPort,
          proxy: connection.proxy,
        },
    askProxyConnectError,
  )
}

export async function connectAskLoopback(urlValue: string): Promise<void> {
  const token = requireAskRunToken(process.env.BOTTEGA_RUN_TOKEN)
  const connection = decideAskLoopbackConnection({
    platform: process.platform,
    askUrl: urlValue,
    HTTP_PROXY: process.env.HTTP_PROXY,
    http_proxy: process.env.http_proxy,
  })
  const socket = await openAskLoopbackSocket(connection)
  socket.write(askAuthPreamble(token))
  await forwardStdioToLoopback(socket, askHandshakeClosedError)
}
