import { createHash, timingSafeEqual } from 'node:crypto'
import { type RequestOptions, request } from 'node:http'
import { createConnection, createServer, type Socket } from 'node:net'

export const RUN_LOOPBACK_PREAMBLE_MAX_BYTES = 4_096
const RUN_LOOPBACK_PREAMBLE_TIMEOUT_MS = 1_000
const LINUX_DIRECT_REMEDY =
  "No HTTP proxy is set on Linux. Run the worker under SRT's network bridge."
const NON_LOOPBACK_PROXY_REMEDY =
  "HTTP proxy must be on 127.0.0.1, ::1, or localhost. Run the worker under SRT's network bridge."

export type AuthenticatedLoopback = { url: string; close(): Promise<void> }
export type ParsedLoopbackPreamble<T> = { runToken: string; context: T }
export type RunLoopbackConnection =
  | { kind: 'direct'; host: '127.0.0.1'; port: number; linuxWithoutProxy: boolean }
  | { kind: 'tunnel'; loopbackHost: '127.0.0.1'; loopbackPort: number; proxy: string }

type StringFields<Fields extends readonly string[]> = { [Field in Fields[number]]: string }

/** Parse one strict JSON-line preamble with exactly the named string fields. */
export function parseRunLoopbackPreamble<const Fields extends readonly string[]>(
  line: Buffer,
  outerKey: string,
  requiredFields: Fields,
): StringFields<Fields> | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(line.toString('utf8'))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const outer = parsed as Record<string, unknown>
  if (Object.keys(outer).length !== 1 || !Object.hasOwn(outer, outerKey)) return null
  const value = outer[outerKey]
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const inner = value as Record<string, unknown>
  if (
    Object.keys(inner).length !== requiredFields.length ||
    requiredFields.some((field) => !Object.hasOwn(inner, field) || typeof inner[field] !== 'string')
  )
    return null
  return inner as StringFields<Fields>
}

function matchingToken(candidate: string, expected: string): boolean {
  const candidateDigest = createHash('sha256').update(candidate).digest()
  const expectedDigest = createHash('sha256').update(expected).digest()
  return timingSafeEqual(candidateDigest, expectedDigest)
}

function authenticateLoopbackSocket(
  socket: Socket,
  expectedToken: string,
  tokenFromLine: (line: Buffer) => string | null,
  timeoutMs = RUN_LOOPBACK_PREAMBLE_TIMEOUT_MS,
): Promise<boolean> {
  if (!expectedToken) {
    socket.destroy()
    return Promise.resolve(false)
  }
  return new Promise((resolve) => {
    let buffered = Buffer.alloc(0)
    const timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref()
    const cleanup = () => {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('end', onClosed)
      socket.off('close', onClosed)
      socket.off('error', onClosed)
    }
    const finish = (accepted: boolean, remainder?: Buffer) => {
      cleanup()
      if (!accepted) socket.destroy()
      else {
        socket.pause()
        if (remainder && remainder.length > 0) socket.unshift(remainder)
      }
      resolve(accepted)
    }
    const onClosed = () => finish(false)
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk])
      const newline = buffered.indexOf(0x0a)
      if (newline < 0) {
        if (buffered.length > RUN_LOOPBACK_PREAMBLE_MAX_BYTES) finish(false)
        return
      }
      if (newline >= RUN_LOOPBACK_PREAMBLE_MAX_BYTES) {
        finish(false)
        return
      }
      const candidate = tokenFromLine(buffered.subarray(0, newline))
      finish(
        candidate !== null && matchingToken(candidate, expectedToken),
        buffered.subarray(newline + 1),
      )
    }
    socket.on('data', onData)
    socket.once('end', onClosed)
    socket.once('close', onClosed)
    socket.once('error', onClosed)
  })
}

/** Own one authenticated loopback listener and its socket lifecycle. */
export async function startRunLoopbackServer<T>(input: {
  expectedToken: string
  label: string
  parsePreamble(line: Buffer): ParsedLoopbackPreamble<T> | null
  onAuthenticatedSocket(socket: Socket, context: T): void
}): Promise<AuthenticatedLoopback> {
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    let context: T | undefined
    void authenticateLoopbackSocket(socket, input.expectedToken, (line) => {
      const parsed = input.parsePreamble(line)
      context = parsed?.context
      return parsed?.runToken ?? null
    }).then((accepted) => {
      if (!accepted || socket.destroyed || context === undefined) return
      try {
        input.onAuthenticatedSocket(socket, context)
        socket.resume()
      } catch {
        socket.destroy()
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error(`${input.label} loopback did not receive a TCP port`)
  }
  let closePromise: Promise<void> | null = null
  return {
    url: `tcp://127.0.0.1:${address.port}`,
    close: () => {
      closePromise ??= new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy()
        if (!server.listening) resolve()
        else server.close(() => resolve())
      })
      return closePromise
    },
  }
}

export function decideRunLoopbackConnection(input: {
  platform: NodeJS.Platform
  urlValue: string
  endpointName: string
  endpointRefusal: string
  HTTP_PROXY?: string
  http_proxy?: string
}): RunLoopbackConnection {
  let url: URL
  try {
    url = new URL(input.urlValue)
  } catch {
    throw new Error(input.endpointRefusal)
  }
  if (url.protocol !== 'tcp:' || url.hostname !== '127.0.0.1' || !url.port) {
    throw new Error(input.endpointRefusal)
  }
  const port = Number(url.port)
  const proxy = input.HTTP_PROXY || input.http_proxy
  if (input.platform === 'linux' && proxy) {
    return { kind: 'tunnel', loopbackHost: '127.0.0.1', loopbackPort: port, proxy }
  }
  return { kind: 'direct', host: '127.0.0.1', port, linuxWithoutProxy: input.platform === 'linux' }
}

export function runLoopbackProxyConnectOptions(
  proxyValue: string,
  loopbackHost: string,
  loopbackPort: number,
): RequestOptions {
  let proxy: URL
  try {
    proxy = new URL(proxyValue)
  } catch {
    throw new Error('HTTP proxy must be a valid http:// URL')
  }
  if (proxy.protocol !== 'http:' || !proxy.hostname)
    throw new Error('HTTP proxy must be a valid http:// URL')
  const hostname = proxy.hostname.toLowerCase()
  if (!['127.0.0.1', '::1', '[::1]', 'localhost'].includes(hostname)) {
    throw new Error(NON_LOOPBACK_PROXY_REMEDY)
  }
  const target = `${loopbackHost}:${loopbackPort}`
  const headers: Record<string, string> = { Host: target }
  if (proxy.username || proxy.password) {
    const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
    headers['Proxy-Authorization'] = `Basic ${Buffer.from(credentials).toString('base64')}`
  }
  return {
    host: proxy.hostname,
    port: proxy.port ? Number(proxy.port) : 80,
    method: 'CONNECT',
    path: target,
    headers,
  }
}

function directSocket(
  connection: Extract<RunLoopbackConnection, { kind: 'direct' }>,
): Promise<Socket> {
  const socket = createConnection({ host: connection.host, port: connection.port })
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket))
    socket.once('error', (error) =>
      reject(
        connection.linuxWithoutProxy ? new Error(`${error.message} ${LINUX_DIRECT_REMEDY}`) : error,
      ),
    )
  })
}

function tunnelSocket(
  connection: Extract<RunLoopbackConnection, { kind: 'tunnel' }>,
  connectError: (host: string, port: string, status: number | undefined) => Error,
): Promise<Socket> {
  const options = runLoopbackProxyConnectOptions(
    connection.proxy,
    connection.loopbackHost,
    connection.loopbackPort,
  )
  return new Promise((resolve, reject) => {
    const proxyRequest = request(options)
    proxyRequest.once('connect', (response, socket, head) => {
      if (
        response.statusCode === undefined ||
        response.statusCode < 200 ||
        response.statusCode >= 300
      ) {
        socket.destroy()
        reject(connectError(String(options.host), String(options.port), response.statusCode))
        return
      }
      if (head.length > 0) socket.unshift(head)
      resolve(socket)
    })
    proxyRequest.once('error', reject)
    proxyRequest.end()
  })
}

export function openRunLoopbackSocket(
  connection: RunLoopbackConnection,
  connectError: (host: string, port: string, status: number | undefined) => Error,
): Promise<Socket> {
  return connection.kind === 'direct'
    ? directSocket(connection)
    : tunnelSocket(connection, connectError)
}

export async function forwardStdioToLoopback(
  socket: Socket,
  closedError: () => Error,
): Promise<void> {
  let receivedBytes = false
  socket.on('data', () => {
    receivedBytes = true
  })
  process.stdin.pipe(socket)
  socket.pipe(process.stdout)
  await new Promise<void>((resolve, reject) => {
    socket.once('close', () => {
      if (receivedBytes) resolve()
      else reject(closedError())
    })
    socket.once('error', reject)
  })
}
