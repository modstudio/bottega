// concern: confined MCP host relay
/**
 * Keeps project MCP processes and their credential-owning environment on the
 * host while forwarding only MCP bytes to one authenticated run loopback.
 */
import { createServer, type Socket } from 'node:net'
import { startParentBound } from '../../../shared/bounded-process.ts'
import { authenticateLoopbackSocket } from '../ask/ask-loopback-auth.ts'
import { decideAskLoopbackConnection, openAskLoopbackSocket } from '../ask/ask-loopback-client.ts'

export type McpRelayLaunch = { command: string; args: string[] }

export type McpRelayLoopback = {
  url: string
  close(): Promise<void>
}

type McpRelayPreamble = { runToken: string; server: string }

export function mcpRelayPreamble(runToken: string, server: string): string {
  return `${JSON.stringify({ bottega_mcp_relay: { run_token: runToken, server } })}\n`
}

function relayPreamble(line: Buffer): McpRelayPreamble | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(line.toString('utf8'))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const outer = parsed as Record<string, unknown>
  if (Object.keys(outer).length !== 1) return null
  const relay = outer.bottega_mcp_relay
  if (!relay || typeof relay !== 'object' || Array.isArray(relay)) return null
  const inner = relay as Record<string, unknown>
  return Object.keys(inner).length === 2 &&
    typeof inner.run_token === 'string' &&
    typeof inner.server === 'string'
    ? { runToken: inner.run_token, server: inner.server }
    : null
}

/** Start the host-owned side of a confined run's project MCP relay. */
export async function startMcpRelayLoopback(
  runId: string,
  token: string,
  servers: Readonly<Record<string, McpRelayLaunch>>,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<McpRelayLoopback> {
  const sockets = new Set<Socket>()
  const children = new Set<Bun.PipedSubprocess>()
  const server = createServer((socket) => {
    sockets.add(socket)
    let child: Bun.PipedSubprocess | null = null
    let requestedServer: string | null = null
    socket.once('close', () => {
      sockets.delete(socket)
      child?.kill()
    })
    void authenticateLoopbackSocket(socket, token, (line) => {
      const preamble = relayPreamble(line)
      requestedServer = preamble?.server ?? null
      return preamble?.runToken ?? null
    }).then((accepted) => {
      if (!accepted || socket.destroyed || !requestedServer) return
      const launch = servers[requestedServer]
      if (!launch) {
        socket.destroy()
        return
      }
      child = startParentBound([launch.command, ...launch.args], {
        name: `project MCP relay ${requestedServer}`,
        env: { ...environment, BOTTEGA_RUN_ID: runId, BOTTEGA_RUN_TOKEN: token },
      })
      children.add(child)
      void child.exited.then(() => {
        children.delete(child!)
        socket.destroy()
      })
      socket.on('data', (chunk) => child?.stdin.write(chunk))
      socket.once('end', () => child?.stdin.end())
      void child.stdout
        .pipeTo(
          new WritableStream({
            write: (chunk) => {
              socket.write(chunk)
            },
          }),
        )
        .catch(() => socket.destroy())
      void child.stderr
        .pipeTo(
          new WritableStream({
            write: (chunk) => {
              process.stderr.write(chunk)
            },
          }),
        )
        .catch(() => {})
      socket.resume()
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
    throw new Error('MCP relay loopback did not receive a TCP port')
  }
  return {
    url: `tcp://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy()
        for (const child of children) child.kill()
        server.close(() => resolve())
      }),
  }
}

/** Forward this credential-free process's stdio to its host MCP server. */
export async function connectMcpRelay(server: string): Promise<void> {
  const url = process.env.BOTTEGA_MCP_RELAY_URL
  if (!url)
    throw new Error('BOTTEGA_MCP_RELAY_URL is required; re-dispatch the run from current main')
  const token = process.env.BOTTEGA_RUN_TOKEN
  if (!token)
    throw new Error('BOTTEGA_RUN_TOKEN is required; re-dispatch the run from current main')
  const connection = decideAskLoopbackConnection({
    platform: process.platform,
    askUrl: url,
    HTTP_PROXY: process.env.HTTP_PROXY,
    http_proxy: process.env.http_proxy,
  })
  const socket = await openAskLoopbackSocket(connection)
  socket.write(mcpRelayPreamble(token, server))
  let receivedMcpBytes = false
  socket.on('data', () => {
    receivedMcpBytes = true
  })
  process.stdin.pipe(socket)
  socket.pipe(process.stdout)
  await new Promise<void>((resolve, reject) => {
    socket.once('close', () => {
      if (receivedMcpBytes) resolve()
      else reject(new Error('MCP relay closed before accepting the handshake; re-dispatch the run'))
    })
    socket.once('error', reject)
  })
}
