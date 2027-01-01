// concern: shell program for Linux tree service relays and readiness

import { shellCommand } from '../sandbox/sandbox-shell-command.ts'

type Relay = { port: number; fd: number }
type Readiness = { port: number } | { argv: readonly string[]; cwd: string }

const loopbacks = shellCommand(['127.0.0.1', '[::1]'])

function closeDescriptors(ports: readonly Relay[]): string {
  return ports.map(({ fd }) => ` ${fd}<&-`).join('')
}

function tcpTarget(port: number): string {
  return `"TCP:$address:"${shellCommand([String(port)])}`
}

function tcpProbe(port: number): string {
  return `socat -u OPEN:/dev/null ${tcpTarget(port)} 2>/dev/null`
}

function relayLoop(relay: Relay, ports: readonly Relay[]): string {
  const close = closeDescriptors(ports.filter(({ fd }) => fd !== relay.fd))
  const listener = shellCommand([`ACCEPT-FD:${relay.fd},fork`])
  return `(
  set +m
  while :; do
    for address in ${loopbacks}; do
      if ${tcpProbe(relay.port)} ${relay.fd}<&-; then
        socat -d0 ${listener} ${tcpTarget(relay.port)}
        break
      fi
    done
    sleep 0.1 ${relay.fd}<&-
  done
)${close} &
relay_${relay.fd}=$!`
}

/** Keep a parent alive for the runtime's bwrap --die-with-parent. */
export function treeServiceLinuxParent(argv: string[]): string[] {
  // Stop signals this recorded group, which contains the bwrap monitor. The
  // sandbox starts a new session. The monitor's death kills its namespace init
  // through --die-with-parent, and Linux then kills the remaining sandbox processes.
  return ['sh', '-c', '"$@"; exit "$?"', 'sh', ...argv]
}

function readinessProbe(readiness: Readiness): string {
  if ('port' in readiness) {
    return `for address in ${loopbacks}; do
    ${tcpProbe(readiness.port)} && return 0
  done
  return 1`
  }
  return `(cd ${shellCommand([readiness.cwd])} && ${shellCommand(readiness.argv)})`
}

/** Build a sandbox command with one relay per inherited listener and an in-sandbox ready marker. */
export function treeServiceLinuxWrapper(input: {
  argv: readonly string[]
  ports: readonly Relay[]
  readiness: Readiness
  marker: string
}): string {
  const { argv, ports, readiness, marker } = input
  const close = closeDescriptors(ports)
  const jobs = [...ports.map(({ fd }) => `"$relay_${fd}"`), '"$readiness_pid"']
  const groups = jobs.map((job) => `-${job}`).join(' ')
  const needsSocat = ports.length > 0 || 'port' in readiness
  return [
    ...(needsSocat
      ? ['command -v socat >/dev/null || { echo "socat is required" >&2; exit 127; }']
      : []),
    // Give each background job its own group so cleanup reaches its child processes.
    'set -m',
    ...ports.map((relay) => relayLoop(relay, ports)),
    `probe() {
  ${readinessProbe(readiness)}
}
(
  until probe; do sleep 0.2; done
  : > ${shellCommand([marker])}
)${close} &
readiness_pid=$!`,
    `set +m
${shellCommand(argv)}${close}
code=$?
kill -- ${groups} 2>/dev/null
wait ${jobs.join(' ')} 2>/dev/null
exit "$code"`,
  ].join('\n')
}
