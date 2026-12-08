// concern: browser-tools
/** Plans and reconciles the opt-in Playwright MCP browser integration for Claude Code. */

import { existsSync, readFileSync } from 'node:fs'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { readMachineValue } from '../../../shared/machine-config.ts'
import {
  HARNESS_INSTALL_TIMEOUT_MS,
  type McpReadback,
  type McpRegistration,
  mutateClaudeMcpRegistration,
  readMcpRegistration,
  runSetupCommand,
  sameMcpRegistration,
  SETUP_COMMAND_TIMEOUT_MS,
  type SetupCommandRunner,
} from './setup-mcp.ts'

export const PLAYWRIGHT_MCP_VERSION = '0.0.86'
// These pins move together. Read the bundled version with:
// npm view @playwright/mcp@<version> dependencies
export const PLAYWRIGHT_MCP_BUNDLED_PLAYWRIGHT_VERSION = '1.66.0-alpha-2026-11-18'
export const BROWSER_TOOLS_NODE_MINIMUM = 20
export const BROWSER_TOOLS_SERVER_NAME = 'playwright'

export type BrowserToolsState = 'installed' | 'missing' | 'unknown'
export type BrowserToolsMcpState = 'registered' | 'missing' | 'drifted' | 'unreadable'
export type BrowserToolsPlanFact = {
  enabled: boolean
  node: { state: 'ok' | 'missing' | 'old'; version: string | null }
  chromium: BrowserToolsState
  libraries: {
    state: 'ok' | 'missing' | 'unknown' | 'not-applicable'
    missing: number | null
  }
  sandboxRestricted: boolean | null
  mcp: BrowserToolsMcpState
  registrationOwned: boolean
  claudeBin: string | null
}

export type BrowserToolsMachineFact = {
  nodePath: string | null
  nodeVersion: string | null
  npxPath: string | null
  claudeBin: string | null
  platform: NodeJS.Platform
}

export type BrowserToolsPlanDecision =
  | { kind: 'install'; claudeBin: string; sandboxRestricted: boolean }
  | { kind: 'remove'; claudeBin: string }
  | null

export type BrowserToolsNotice = { message: string; fix: string; blocking: false }

export function browserToolsServer(sandboxRestricted: boolean): McpRegistration {
  return {
    name: BROWSER_TOOLS_SERVER_NAME,
    command: 'npx',
    args: [
      '-y',
      `@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`,
      '--headless',
      '--browser',
      'chromium',
      '--isolated',
      ...(sandboxRestricted ? ['--no-sandbox'] : []),
    ],
  }
}

export function browserToolsInstallArgv(): string[] {
  return [
    'npx',
    '-y',
    `playwright@${PLAYWRIGHT_MCP_BUNDLED_PLAYWRIGHT_VERSION}`,
    'install',
    'chromium',
    '--only-shell',
  ]
}

export function browserToolsLibraryFix(): string {
  return `sudo npx -y playwright@${PLAYWRIGHT_MCP_BUNDLED_PLAYWRIGHT_VERSION} install-deps chromium`
}

function browserToolsDryRunArgv(command: 'install' | 'install-deps'): string[] {
  return [
    'npx',
    '-y',
    `playwright@${PLAYWRIGHT_MCP_BUNDLED_PLAYWRIGHT_VERSION}`,
    command,
    'chromium',
    ...(command === 'install' ? ['--only-shell'] : []),
    '--dry-run',
  ]
}

function successful(result: ReturnType<SetupCommandRunner>): boolean {
  return result.exitCode === 0 && !result.timedOut && result.error === null
}

function nodeMajor(version: string | null): number | null {
  if (!version) return null
  const match = version.match(/(?:^|\s)v?(\d+)(?:\.|$)/)
  return match ? Number(match[1]) : null
}

export function browserToolsNodeState(
  machine: Pick<BrowserToolsMachineFact, 'nodePath' | 'nodeVersion' | 'npxPath'>,
): BrowserToolsPlanFact['node'] {
  if (!machine.nodePath || !machine.npxPath) return { state: 'missing', version: null }
  const major = nodeMajor(machine.nodeVersion)
  return major !== null && major >= BROWSER_TOOLS_NODE_MINIMUM
    ? { state: 'ok', version: machine.nodeVersion }
    : { state: 'old', version: machine.nodeVersion }
}

function chromiumInstallLocation(output: string): string | null {
  return output.match(/^\s*Install location:\s*(.+?)\s*$/im)?.[1] ?? null
}

function inspectChromium(runner: SetupCommandRunner): BrowserToolsState {
  const result = runner(browserToolsDryRunArgv('install'), SETUP_COMMAND_TIMEOUT_MS)
  if (!successful(result)) return 'unknown'
  const location = chromiumInstallLocation(`${result.stdout}\n${result.stderr}`)
  if (!location) return 'unknown'
  return existsSync(location) ? 'installed' : 'missing'
}

export function dependencyPackages(output: string): string[] {
  const command = output.match(/apt-get\s+install\s+-y(?:\s+--no-install-recommends)?([\s\S]+)/i)?.[1]
  if (!command) return []
  const packages: string[] = []
  for (const raw of command.replaceAll('\\\n', ' ').trim().split(/\s+/)) {
    const value = raw.replace(/^['"]|['";]$/g, '')
    if (!/^[a-z0-9][a-z0-9+.:~-]*$/i.test(value)) break
    packages.push(value)
  }
  return packages
}

function inspectLibraries(runner: SetupCommandRunner): BrowserToolsPlanFact['libraries'] {
  const dryRun = runner(browserToolsDryRunArgv('install-deps'), SETUP_COMMAND_TIMEOUT_MS)
  if (!successful(dryRun)) return { state: 'unknown', missing: null }
  const packages = dependencyPackages(`${dryRun.stdout}\n${dryRun.stderr}`)
  if (!packages.length) return { state: 'unknown', missing: null }
  const query = runner(
    ['dpkg-query', '--show', '--showformat=${binary:Package}\t${db:Status-Abbrev}\n', ...packages],
    SETUP_COMMAND_TIMEOUT_MS,
  )
  const installed = new Set(
    query.stdout
      .split(/\r?\n/)
      .map((line) => line.match(/^([^\t]+)\tii\s*$/)?.[1])
      .filter((name): name is string => Boolean(name)),
  )
  const missing = packages.filter((name) => !installed.has(name)).length
  return { state: missing === 0 ? 'ok' : 'missing', missing }
}

function sandboxRestriction(platform: NodeJS.Platform): boolean | null {
  if (platform !== 'linux') return false
  try {
    return readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() === '1'
  } catch {
    return null
  }
}

function mcpState(
  readback: McpReadback,
  restricted: boolean | null,
): Pick<BrowserToolsPlanFact, 'mcp' | 'registrationOwned'> {
  if (readback.status === 'absent') return { mcp: 'missing', registrationOwned: false }
  if (readback.status === 'unreadable') return { mcp: 'unreadable', registrationOwned: false }
  const variants = [browserToolsServer(false), browserToolsServer(true)]
  const owned = variants.some((server) => sameUserRegistration(readback, server))
  const desired = sameUserRegistration(readback, browserToolsServer(restricted === true))
  return { mcp: desired ? 'registered' : 'drifted', registrationOwned: owned }
}

function sameUserRegistration(readback: McpReadback, server: McpRegistration): boolean {
  return (
    readback.status === 'registered' &&
    (readback.scope ?? 'user') === 'user' &&
    sameMcpRegistration(readback, server)
  )
}

export function decideBrowserToolsPlan(fact: BrowserToolsPlanFact): BrowserToolsPlanDecision {
  if (
    fact.enabled &&
    fact.node.state === 'ok' &&
    fact.claudeBin &&
    fact.sandboxRestricted !== null
  ) {
    return {
      kind: 'install',
      claudeBin: fact.claudeBin,
      sandboxRestricted: fact.sandboxRestricted,
    }
  }
  if (!fact.enabled && fact.registrationOwned && fact.claudeBin) {
    return { kind: 'remove', claudeBin: fact.claudeBin }
  }
  return null
}

export function browserToolsNotices(fact: BrowserToolsPlanFact): BrowserToolsNotice[] {
  if (!fact.enabled) return []
  const notices: BrowserToolsNotice[] = []
  if (fact.node.state !== 'ok') {
    notices.push({
      message:
        fact.node.state === 'missing'
          ? `browser tools need Node ${BROWSER_TOOLS_NODE_MINIMUM} or later and npx`
          : `browser tools need Node ${BROWSER_TOOLS_NODE_MINIMUM} or later; found ${fact.node.version ?? 'an unreadable version'}`,
      fix: `install Node ${BROWSER_TOOLS_NODE_MINIMUM} or later`,
      blocking: false,
    })
  }
  if (fact.libraries.state === 'missing' || fact.libraries.state === 'unknown') {
    notices.push({
      message:
        fact.libraries.state === 'missing'
          ? `Chromium is missing ${fact.libraries.missing} system librar${fact.libraries.missing === 1 ? 'y' : 'ies'}`
          : 'Chromium system libraries could not be established',
      fix: browserToolsLibraryFix(),
      blocking: false,
    })
  }
  if (!fact.claudeBin) {
    notices.push({
      message: 'browser tools need Claude Code to register the Playwright MCP server',
      fix: 'install Claude Code',
      blocking: false,
    })
  }
  if (fact.sandboxRestricted === null) {
    notices.push({
      message: 'the Chromium sandbox policy could not be established',
      fix: `check /proc/sys/kernel/apparmor_restrict_unprivileged_userns, then re-run ${PLATFORM_SLUG} machine setup plan`,
      blocking: false,
    })
  }
  return notices
}

export function gatherBrowserToolsPlanFact(
  machine: BrowserToolsMachineFact,
  environment: Record<string, string | undefined> = process.env,
  runner: SetupCommandRunner = runSetupCommand,
): BrowserToolsPlanFact {
  const enabled = readMachineValue('machine.browser_tools', environment) === 'on'
  const node = browserToolsNodeState(machine)
  const restricted = sandboxRestriction(machine.platform)
  const readback = machine.claudeBin
    ? readMcpRegistration('claude', machine.claudeBin, BROWSER_TOOLS_SERVER_NAME, runner)
    : ({ status: 'absent' } as const)
  const registration = mcpState(readback, restricted)
  if (!enabled) {
    return {
      enabled,
      node,
      chromium: 'unknown',
      libraries: { state: 'not-applicable', missing: null },
      sandboxRestricted: restricted,
      ...registration,
      claudeBin: machine.claudeBin,
    }
  }
  return {
    enabled,
    node,
    chromium: node.state === 'ok' ? inspectChromium(runner) : 'unknown',
    libraries:
      machine.platform === 'linux' && node.state === 'ok'
        ? inspectLibraries(runner)
        : machine.platform === 'linux'
          ? { state: 'unknown', missing: null }
          : { state: 'not-applicable', missing: null },
    sandboxRestricted: restricted,
    ...registration,
    claudeBin: machine.claudeBin,
  }
}

function requireReadableRegistration(readback: McpReadback): void {
  if (readback.status === 'unreadable') throw new Error(readback.detail)
}

export function applyBrowserTools(
  claudeBin: string,
  sandboxRestricted: boolean,
  runner: SetupCommandRunner = runSetupCommand,
): { status: 'applied' | 'unchanged'; message: string | null } {
  let changed = false
  if (inspectChromium(runner) !== 'installed') {
    const install = runner(browserToolsInstallArgv(), HARNESS_INSTALL_TIMEOUT_MS)
    if (!successful(install)) {
      throw new Error(
        `could not install the Chromium headless shell; run ${browserToolsInstallArgv().join(' ')}`,
      )
    }
    changed = true
  }
  const server = browserToolsServer(sandboxRestricted)
  const current = readMcpRegistration('claude', claudeBin, server.name, runner)
  requireReadableRegistration(current)
  if (!sameUserRegistration(current, server)) {
    if (current.status === 'registered' && (current.scope ?? 'user') === 'user') {
      mutateClaudeMcpRegistration({
        port: { bin: claudeBin, runner },
        server,
        action: 'remove',
        scope: 'user',
      })
    }
    mutateClaudeMcpRegistration({
      port: { bin: claudeBin, runner },
      server,
      action: 'add',
      scope: 'user',
    })
    const verified = readMcpRegistration('claude', claudeBin, server.name, runner)
    if (!sameUserRegistration(verified, server)) {
      throw new Error('claude Playwright MCP registration did not match after add')
    }
    changed = true
  }
  return { status: changed ? 'applied' : 'unchanged', message: null }
}

export function removeBrowserTools(
  claudeBin: string,
  runner: SetupCommandRunner = runSetupCommand,
): { status: 'applied' | 'unchanged'; message: string | null } {
  const current = readMcpRegistration('claude', claudeBin, BROWSER_TOOLS_SERVER_NAME, runner)
  requireReadableRegistration(current)
  const owned =
    sameUserRegistration(current, browserToolsServer(false)) ||
    sameUserRegistration(current, browserToolsServer(true))
  if (!owned) return { status: 'unchanged', message: 'browser cache kept' }
  mutateClaudeMcpRegistration({
    port: { bin: claudeBin, runner },
    server: browserToolsServer(false),
    action: 'remove',
    scope: 'user',
  })
  return { status: 'applied', message: 'browser cache kept' }
}
