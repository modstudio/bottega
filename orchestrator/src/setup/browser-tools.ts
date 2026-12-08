// concern: browser-tools
/** Plans and reconciles the opt-in Playwright MCP browser integration for Claude Code. */

import { existsSync, readFileSync } from 'node:fs'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { readMachineValue } from '../../../shared/machine-config.ts'
import { nodeVersionMeetsMajor } from '../../../shared/node-requirement.ts'
import {
  HARNESS_INSTALL_TIMEOUT_MS,
  type McpReadback,
  type McpRegistration,
  mutateClaudeMcpRegistration,
  readMcpRegistration,
  runSetupCommand,
  SETUP_COMMAND_TIMEOUT_MS,
  type SetupCommandRunner,
  sameMcpRegistration,
} from './setup-mcp.ts'

export const PLAYWRIGHT_MCP_VERSION = '0.0.86'
// These pins move together. Read the bundled version with:
// npm view @playwright/mcp@<version> dependencies
export const PLAYWRIGHT_MCP_BUNDLED_PLAYWRIGHT_VERSION = '1.66.0-alpha-2026-11-18'
const BROWSER_TOOLS_NODE_MINIMUM = 20
const BROWSER_TOOLS_SERVER_NAME = 'playwright'

type BrowserToolsState = 'installed' | 'missing' | 'unknown'
type BrowserToolsMcpState = 'registered' | 'missing' | 'drifted' | 'foreign' | 'unreadable'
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
  mcpDetail: string | null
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
export type BrowserToolsGuidance = {
  part: 'node' | 'chromium' | 'libraries' | 'sandbox' | 'claude' | 'mcp'
  message: string
  fix: string
}

function nodeGuidance(fact: BrowserToolsPlanFact): BrowserToolsGuidance | null {
  if (fact.node.state === 'ok') return null
  return {
    part: 'node',
    message:
      fact.node.state === 'missing'
        ? `browser tools need Node ${BROWSER_TOOLS_NODE_MINIMUM} or later and npx`
        : `browser tools need Node ${BROWSER_TOOLS_NODE_MINIMUM} or later; found ${fact.node.version ?? 'an unreadable version'}`,
    fix: `install Node ${BROWSER_TOOLS_NODE_MINIMUM} or later`,
  }
}

function librariesGuidance(fact: BrowserToolsPlanFact): BrowserToolsGuidance | null {
  if (fact.libraries.state !== 'missing' && fact.libraries.state !== 'unknown') return null
  return {
    part: 'libraries',
    message:
      fact.libraries.state === 'missing'
        ? `Chromium is missing ${fact.libraries.missing} system librar${fact.libraries.missing === 1 ? 'y' : 'ies'}`
        : 'Chromium system libraries could not be established',
    fix: browserToolsLibraryFix(),
  }
}

function mcpGuidance(fact: BrowserToolsPlanFact): BrowserToolsGuidance | null {
  if (!fact.claudeBin || fact.mcp === 'registered') return null
  const fix =
    fact.mcp === 'foreign'
      ? `claude mcp remove playwright, then re-run ${PLATFORM_SLUG} machine setup apply`
      : fact.mcp === 'unreadable'
        ? `claude mcp get playwright, then re-run ${PLATFORM_SLUG} machine setup apply`
        : `${PLATFORM_SLUG} machine setup apply`
  return {
    part: 'mcp',
    message:
      fact.mcp === 'foreign'
        ? `browser tools found an existing ${fact.mcpDetail ?? 'playwright MCP registration'}`
        : fact.mcp === 'unreadable'
          ? `Playwright MCP registration could not be read: ${fact.mcpDetail ?? 'unknown readback error'}`
          : `Playwright MCP registration is ${fact.mcp}`,
    fix,
  }
}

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
    `@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`,
    'install-browser',
    'chrome-for-testing',
    '--no-shell',
  ]
}

function playwrightCliArgv(command: 'install-deps', options: { dryRun?: boolean } = {}): string[] {
  return [
    'npx',
    '-y',
    `playwright@${PLAYWRIGHT_MCP_BUNDLED_PLAYWRIGHT_VERSION}`,
    command,
    'chromium',
    ...(options.dryRun ? ['--dry-run'] : []),
  ]
}

export function browserToolsLibraryFix(): string {
  return ['sudo', ...playwrightCliArgv('install-deps')].join(' ')
}

function browserToolsDryRunArgv(command: 'install' | 'install-deps'): string[] {
  return command === 'install'
    ? [...browserToolsInstallArgv(), '--dry-run']
    : playwrightCliArgv('install-deps', { dryRun: true })
}

function successful(result: ReturnType<SetupCommandRunner>): boolean {
  return result.exitCode === 0 && !result.timedOut && result.error === null
}

function browserToolsNodeState(
  machine: Pick<BrowserToolsMachineFact, 'nodePath' | 'nodeVersion' | 'npxPath'>,
): BrowserToolsPlanFact['node'] {
  if (!machine.nodePath || !machine.npxPath) return { state: 'missing', version: null }
  const meetsMinimum = machine.nodeVersion
    ? nodeVersionMeetsMajor(machine.nodeVersion, BROWSER_TOOLS_NODE_MINIMUM)
    : null
  return meetsMinimum === true
    ? { state: 'ok', version: machine.nodeVersion }
    : { state: 'old', version: machine.nodeVersion }
}

function chromiumInstallLocation(output: string): string | null {
  const lines = output.split(/\r?\n/)
  const header = lines.findIndex((line) => line.includes('(playwright chromium v'))
  if (header === -1) return null
  for (const line of lines.slice(header + 1)) {
    if (!line.trim()) break
    const location = line.match(/^\s*Install location:\s*(.+?)\s*$/i)?.[1]
    if (location) return location
  }
  return null
}

function inspectChromium(runner: SetupCommandRunner): BrowserToolsState {
  const result = runner(browserToolsDryRunArgv('install'), SETUP_COMMAND_TIMEOUT_MS)
  if (!successful(result)) return 'unknown'
  const location = chromiumInstallLocation(`${result.stdout}\n${result.stderr}`)
  if (!location) return 'unknown'
  return existsSync(`${location}/INSTALLATION_COMPLETE`) ? 'installed' : 'missing'
}

export function dependencyPackages(output: string): string[] {
  const command = output.match(
    /apt-get\s+install\s+-y(?:\s+--no-install-recommends)?([\s\S]+)/i,
  )?.[1]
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
  const output = `${dryRun.stdout}\n${dryRun.stderr}`
  const packages = dependencyPackages(output)
  if (/^\s*All system dependencies are installed\.\s*$/im.test(output)) {
    return { state: 'ok', missing: 0 }
  }
  if (!packages.length) return { state: 'unknown', missing: null }
  const query = runner(
    ['dpkg-query', '--show', `--showformat=\${Package}\t\${db:Status-Abbrev}\n`, ...packages],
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

export function sandboxRestriction(
  platform: NodeJS.Platform,
  path = '/proc/sys/kernel/apparmor_restrict_unprivileged_userns',
): boolean | null {
  if (platform !== 'linux') return false
  try {
    const value = readFileSync(path, 'utf8').trim()
    if (value === '1') return true
    if (value === '0') return false
    return null
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? false : null
  }
}

function mcpState(
  readback: McpReadback,
  restricted: boolean | null,
): Pick<BrowserToolsPlanFact, 'mcp' | 'mcpDetail' | 'registrationOwned'> {
  if (readback.status === 'absent') {
    return { mcp: 'missing', mcpDetail: null, registrationOwned: false }
  }
  if (readback.status === 'unreadable') {
    return { mcp: 'unreadable', mcpDetail: readback.detail, registrationOwned: false }
  }
  const owned = setupOwnsRegistration(readback)
  const desired = sameUserRegistration(readback, browserToolsServer(restricted === true))
  if (desired) return { mcp: 'registered', mcpDetail: null, registrationOwned: true }
  if (owned) return { mcp: 'drifted', mcpDetail: null, registrationOwned: true }
  const scope = readback.status === 'registered' ? (readback.scope ?? 'user') : 'unknown'
  return {
    mcp: 'foreign',
    mcpDetail: `${scope}-scope playwright registration (${readback.command} ${readback.args.join(' ')})`,
    registrationOwned: false,
  }
}

function setupOwnsRegistration(readback: McpReadback): boolean {
  return (
    readback.status === 'registered' &&
    (readback.scope ?? 'user') === 'user' &&
    readback.command === 'npx' &&
    readback.args.some((arg) => /^@playwright\/mcp@.+$/.test(arg)) &&
    readback.args.includes('--headless') &&
    readback.args.includes('--isolated')
  )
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
    fact.sandboxRestricted !== null &&
    fact.mcp !== 'foreign' &&
    fact.mcp !== 'unreadable' &&
    (fact.chromium === 'missing' || fact.mcp === 'missing' || fact.mcp === 'drifted')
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

export function browserToolsGuidance(
  fact: BrowserToolsPlanFact,
  recheck: 'setup plan' | 'doctor',
): BrowserToolsGuidance[] {
  if (!fact.enabled) return []
  const guidance: Array<BrowserToolsGuidance | null> = [
    nodeGuidance(fact),
    fact.node.state !== 'ok' || fact.chromium === 'installed'
      ? null
      : {
          part: 'chromium',
          message:
            fact.chromium === 'unknown'
              ? 'Chromium install state could not be established'
              : 'Chrome for Testing is missing',
          fix:
            fact.chromium === 'unknown'
              ? `${browserToolsDryRunArgv('install').join(' ')}, then re-run ${PLATFORM_SLUG} machine ${recheck}`
              : browserToolsInstallArgv().join(' '),
        },
    librariesGuidance(fact),
    fact.claudeBin
      ? null
      : {
          part: 'claude',
          message: 'browser tools need Claude Code to register the Playwright MCP server',
          fix: 'install Claude Code',
        },
    fact.sandboxRestricted !== null
      ? null
      : {
          part: 'sandbox',
          message: 'the Chromium sandbox policy could not be established',
          fix: `check /proc/sys/kernel/apparmor_restrict_unprivileged_userns, then re-run ${PLATFORM_SLUG} machine ${recheck}`,
        },
    mcpGuidance(fact),
  ]
  return guidance.filter((item): item is BrowserToolsGuidance => item !== null)
}

export function browserToolsNotices(fact: BrowserToolsPlanFact): BrowserToolsNotice[] {
  const guidance = browserToolsGuidance(fact, 'setup plan')
  return guidance
    .filter(({ part }) => part !== 'mcp' && (part !== 'chromium' || fact.chromium === 'unknown'))
    .concat(
      guidance.filter(
        ({ part }) => part === 'mcp' && (fact.mcp === 'foreign' || fact.mcp === 'unreadable'),
      ),
    )
    .map(({ message, fix }) => ({ message, fix, blocking: false }))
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
  let message: string | null = null
  const server = browserToolsServer(sandboxRestricted)
  const current = readMcpRegistration('claude', claudeBin, server.name, runner)
  requireReadableRegistration(current)
  if (current.status === 'registered' && !setupOwnsRegistration(current)) {
    return { status: 'unchanged', message: 'existing playwright registration kept' }
  }
  const chromium = inspectChromium(runner)
  if (chromium === 'missing') {
    const install = runner(browserToolsInstallArgv(), HARNESS_INSTALL_TIMEOUT_MS)
    if (!successful(install)) {
      throw new Error(
        `could not install Chrome for Testing; run ${browserToolsInstallArgv().join(' ')}`,
      )
    }
    changed = true
  } else if (chromium === 'unknown') {
    message = 'Chromium install state could not be established; Chromium was left unchanged'
  }
  if (!sameUserRegistration(current, server)) {
    if (setupOwnsRegistration(current)) {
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
  return { status: changed ? 'applied' : 'unchanged', message }
}

export function removeBrowserTools(
  claudeBin: string,
  runner: SetupCommandRunner = runSetupCommand,
): { status: 'applied' | 'unchanged'; message: string | null } {
  const current = readMcpRegistration('claude', claudeBin, BROWSER_TOOLS_SERVER_NAME, runner)
  requireReadableRegistration(current)
  if (!setupOwnsRegistration(current)) {
    return { status: 'unchanged', message: 'browser cache kept' }
  }
  mutateClaudeMcpRegistration({
    port: { bin: claudeBin, runner },
    server: browserToolsServer(false),
    action: 'remove',
    scope: 'user',
  })
  return { status: 'applied', message: 'browser cache kept' }
}
