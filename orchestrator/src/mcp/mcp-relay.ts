// concern: confined MCP host relay
/**
 * Keeps project MCP processes and their credential-owning environment on the
 * host while forwarding only MCP bytes to one authenticated run loopback.
 */
import { startParentBound } from '../../../shared/bounded-process.ts'
import { startRunLoopbackServer } from '../ask/ask-loopback-auth.ts'
import { decideAskLoopbackConnection, openAskLoopbackSocket } from '../ask/ask-loopback-client.ts'

export type McpRelayLaunch = { command: string; args: string[] }

export type McpRelayLoopback = {
  url: string
  close(): Promise<void>
}

export const MCP_RELAY_MAX_LIVE_CHILDREN_PER_SERVER = 2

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
  const children = new Set<Bun.PipedSubprocess>()
  const liveChildrenByServer = new Map<string, number>()
  const loopback = await startRunLoopbackServer({
    expectedToken: token,
    label: 'MCP relay',
    parsePreamble: (line) => {
      const parsed = relayPreamble(line)
      return parsed ? { runToken: parsed.runToken, context: parsed.server } : null
    },
    onAuthenticatedSocket: (socket, requestedServer) => {
      const launch = servers[requestedServer]
      if (!launch) {
        socket.destroy()
        return
      }
      const liveChildren = liveChildrenByServer.get(requestedServer) ?? 0
      if (liveChildren >= MCP_RELAY_MAX_LIVE_CHILDREN_PER_SERVER) {
        socket.destroy()
        return
      }
      liveChildrenByServer.set(requestedServer, liveChildren + 1)
      let child: Bun.PipedSubprocess | null = null
      socket.once('close', () => {
        child?.kill()
      })
      try {
        child = startParentBound([launch.command, ...launch.args], {
          name: `project MCP relay ${requestedServer}`,
          env: { ...environment, BOTTEGA_RUN_ID: runId, BOTTEGA_RUN_TOKEN: token },
        })
      } catch (error) {
        liveChildrenByServer.set(requestedServer, liveChildren)
        throw error
      }
      children.add(child)
      void child.exited.then(() => {
        children.delete(child!)
        const remaining = (liveChildrenByServer.get(requestedServer) ?? 1) - 1
        if (remaining > 0) liveChildrenByServer.set(requestedServer, remaining)
        else liveChildrenByServer.delete(requestedServer)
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
    },
  })
  return {
    url: loopback.url,
    close: async () => {
      const closingChildren = [...children]
      for (const child of closingChildren) child.kill()
      await loopback.close()
      await Promise.allSettled(closingChildren.map((child) => child.exited))
    },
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
    endpointName: 'BOTTEGA_MCP_RELAY_URL',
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
