// concern: confined MCP host relay
/**
 * Keeps project MCP processes and their credential-owning environment on the
 * host while forwarding only MCP bytes to one authenticated run loopback.
 */
import { startParentBound } from '../../../shared/bounded-process.ts'
import {
  decideRunLoopbackConnection,
  forwardStdioToLoopback,
  openRunLoopbackSocket,
  parseRunLoopbackPreamble,
  startRunLoopbackServer,
} from '../loopback/run-loopback.ts'
import { sanitizeProbeError } from './mcp-probe.ts'

export type McpRelayLaunch = { command: string; args: string[] }

export type McpRelayLoopback = {
  url: string
  close(): Promise<void>
}

export const MCP_RELAY_MAX_LIVE_CHILDREN_PER_SERVER = 2

type McpRelayPreamble = { runToken: string; server: string }
const MCP_RELAY_PREAMBLE_KEY = 'bottega_mcp_relay'
const MCP_RELAY_URL_REFUSAL =
  'BOTTEGA_MCP_RELAY_URL must name a tcp://127.0.0.1:<port> endpoint; re-dispatch the run from current main'

export function mcpRelayPreamble(runToken: string, server: string): string {
  return `${JSON.stringify({ [MCP_RELAY_PREAMBLE_KEY]: { run_token: runToken, server } })}\n`
}

function relayPreamble(line: Buffer): McpRelayPreamble | null {
  const parsed = parseRunLoopbackPreamble(line, MCP_RELAY_PREAMBLE_KEY, [
    'run_token',
    'server',
  ] as const)
  return parsed ? { runToken: parsed.run_token, server: parsed.server } : null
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
      const launch = Object.hasOwn(servers, requestedServer) ? servers[requestedServer] : undefined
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
              const secrets = [token, ...Object.values(environment)].filter(
                (value): value is string => typeof value === 'string' && value.length >= 8,
              )
              process.stderr.write(sanitizeProbeError(Buffer.from(chunk).toString('utf8'), secrets))
            },
          }),
        )
        .catch(() => {})
    },
  })
  let closePromise: Promise<void> | null = null
  return {
    url: loopback.url,
    close: () => {
      closePromise ??= (async () => {
        const closingChildren = [...children]
        for (const child of closingChildren) child.kill()
        await loopback.close()
        await Promise.allSettled(closingChildren.map((child) => child.exited))
      })()
      return closePromise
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
  const connection = decideRunLoopbackConnection({
    platform: process.platform,
    urlValue: url,
    endpointName: 'BOTTEGA_MCP_RELAY_URL',
    endpointRefusal: MCP_RELAY_URL_REFUSAL,
    HTTP_PROXY: process.env.HTTP_PROXY,
    http_proxy: process.env.http_proxy,
  })
  const socket = await openRunLoopbackSocket(
    connection,
    (host, port, status) =>
      new Error(
        `MCP relay proxy CONNECT through ${host}:${port} failed with status ${String(status ?? 'unknown')}; re-dispatch the run`,
      ),
  )
  socket.write(mcpRelayPreamble(token, server))
  await forwardStdioToLoopback(
    socket,
    () => new Error('MCP relay closed before accepting the handshake; re-dispatch the run'),
  )
}
