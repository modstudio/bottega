import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { setMachineValue } from '../../../shared/machine-config.ts'
import {
  applyBrowserTools,
  type BrowserToolsPlanFact,
  browserToolsInstallArgv,
  browserToolsLibraryFix,
  browserToolsNotices,
  browserToolsServer,
  decideBrowserToolsPlan,
  dependencyPackages,
  gatherBrowserToolsPlanFact,
  PLAYWRIGHT_MCP_BUNDLED_PLAYWRIGHT_VERSION,
  PLAYWRIGHT_MCP_VERSION,
  removeBrowserTools,
  sandboxRestriction,
} from './browser-tools.ts'
import type { McpRegistration, SetupCommandResult, SetupCommandRunner } from './setup-mcp.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const result = (stdout = '', exitCode = 0): SetupCommandResult => ({
  exitCode,
  stdout,
  stderr: '',
  timedOut: false,
  error: null,
})

function fact(overrides: Partial<BrowserToolsPlanFact> = {}): BrowserToolsPlanFact {
  return {
    enabled: true,
    node: { state: 'ok', version: '20.18.0' },
    chromium: 'installed',
    libraries: { state: 'ok', missing: 0 },
    sandboxRestricted: false,
    mcp: 'registered',
    mcpDetail: null,
    registrationOwned: true,
    claudeBin: '/bin/claude',
    ...overrides,
  }
}

test('install decision carries the Claude binary and restricted sandbox state', () => {
  expect(decideBrowserToolsPlan(fact({ sandboxRestricted: true, chromium: 'missing' }))).toEqual({
    kind: 'install',
    claudeBin: '/bin/claude',
    sandboxRestricted: true,
  })
})

test('a missing sandbox sysctl is unrestricted while unreadable values stay unknown', () => {
  const root = mkdtempSync(join(tmpdir(), 'browser-tools-sandbox-'))
  roots.push(root)
  expect(sandboxRestriction('linux', join(root, 'missing'))).toBe(false)
  const sysctl = join(root, 'sysctl')
  writeFileSync(sysctl, 'unexpected\n')
  expect(sandboxRestriction('linux', sysctl)).toBeNull()
})

test('enabled Linux notices name the Node and exact root library remedies without unusable Chromium guidance', () => {
  const notices = browserToolsNotices(
    fact({
      node: { state: 'missing', version: null },
      chromium: 'unknown',
      libraries: { state: 'unknown', missing: null },
    }),
  )
  expect(notices).toEqual([
    {
      message: 'browser tools need Node 20 or later and npx',
      fix: 'install Node 20 or later',
      blocking: false,
    },
    {
      message: 'Chromium system libraries could not be established',
      fix: browserToolsLibraryFix(),
      blocking: false,
    },
  ])
  expect(browserToolsLibraryFix()).toBe(
    `sudo npx -y playwright@${PLAYWRIGHT_MCP_BUNDLED_PLAYWRIGHT_VERSION} install-deps chromium`,
  )
})

test('unknown Chromium state is a notice with the exact dry-run probe', () => {
  expect(browserToolsNotices(fact({ chromium: 'unknown' }))).toEqual([
    {
      message: 'Chromium install state could not be established',
      fix: `npx -y @playwright/mcp@${PLAYWRIGHT_MCP_VERSION} install-browser chrome-for-testing --no-shell --dry-run, then re-run ${PLATFORM_SLUG} machine setup plan`,
      blocking: false,
    },
  ])
})

test('a foreign registration produces a non-blocking removal notice', () => {
  expect(
    browserToolsNotices(
      fact({
        mcp: 'foreign',
        mcpDetail: 'local-scope playwright registration (custom serve)',
        registrationOwned: false,
      }),
    ),
  ).toEqual([
    {
      message: 'browser tools found an existing local-scope playwright registration (custom serve)',
      fix: `claude mcp remove playwright, then re-run ${PLATFORM_SLUG} machine setup apply`,
      blocking: false,
    },
  ])
})

test('dependency package parsing follows Playwright install-deps dry-run output', () => {
  expect(
    dependencyPackages(
      'sudo -- sh -c "apt-get update && apt-get install -y --no-install-recommends libnss3 libatk1.0-0t64 libasound2t64"',
    ),
  ).toEqual(['libnss3', 'libatk1.0-0t64', 'libasound2t64'])
})

test('gathers all-installed Chromium libraries as ok', () => {
  const root = mkdtempSync(join(tmpdir(), 'browser-tools-libraries-'))
  roots.push(root)
  const environment = { BOTTEGA_CONFIG_HOME: join(root, 'config') }
  setMachineValue('machine.browser_tools', 'on', environment)
  const runner: SetupCommandRunner = (argv) => {
    if (argv.includes('install-deps')) return result('All system dependencies are installed.\n')
    if (argv.includes('--dry-run')) return result('Install location: /missing/chromium')
    if (argv[1] === 'mcp') return result('No MCP server named "playwright".', 1)
    return result('', 1)
  }
  expect(
    gatherBrowserToolsPlanFact(
      {
        nodePath: '/bin/node',
        nodeVersion: 'v20.18.0',
        npxPath: '/bin/npx',
        claudeBin: '/bin/claude',
        platform: 'linux',
      },
      environment,
      runner,
    ).libraries,
  ).toEqual({ state: 'ok', missing: 0 })
})

function browserRunner(input: {
  installed: boolean | 'incomplete' | 'no-chromium-block' | 'unknown'
  registration: McpRegistration | null
}): {
  runner: SetupCommandRunner
  calls: string[][]
  cache: string
  registration: () => McpRegistration | null
} {
  const root = mkdtempSync(join(tmpdir(), 'browser-tools-'))
  roots.push(root)
  const cache = join(root, 'chromium-1255')
  if (input.installed === true || input.installed === 'incomplete') {
    mkdirSync(cache)
    if (input.installed === true) writeFileSync(join(cache, 'INSTALLATION_COMPLETE'), '')
  }
  let registration = input.registration
  const calls: string[][] = []
  const runner: SetupCommandRunner = (argv) => {
    calls.push(argv)
    if (argv.includes('--dry-run') && argv.includes('install-browser')) {
      return chromiumDryRunResult(input.installed, cache)
    }
    if (argv.includes('install-browser') && !argv.includes('--dry-run')) {
      mkdirSync(cache, { recursive: true })
      writeFileSync(join(cache, 'INSTALLATION_COMPLETE'), '')
      return result()
    }
    if (argv[1] === 'mcp' && argv[2] === 'get') {
      return registration
        ? result(
            `Command: ${registration.command}\nArgs: ${JSON.stringify(registration.args)}\nScope: User\n`,
          )
        : result('No MCP server named "playwright". Try adding it with `claude mcp add`.', 1)
    }
    if (argv[1] === 'mcp' && argv[2] === 'remove') {
      registration = null
      return result()
    }
    if (argv[1] === 'mcp' && argv[2] === 'add') {
      const separator = argv.indexOf('--')
      registration = {
        name: 'playwright',
        command: argv[separator + 1]!,
        args: argv.slice(separator + 2),
      }
      return result()
    }
    return result('', 1)
  }
  return { runner, calls, cache, registration: () => registration }
}

function chromiumDryRunResult(
  installed: boolean | 'incomplete' | 'no-chromium-block' | 'unknown',
  cache: string,
): SetupCommandResult {
  if (installed === 'unknown') return result('', 1)
  if (installed === 'no-chromium-block') {
    return result(
      'FFmpeg (playwright ffmpeg v1013)\n  Install location: /missing/ffmpeg-1013\n  Download url: https://example.test/ffmpeg.zip\n',
    )
  }
  return result(
    `╔══════════════════════════════════════╗\n║ WARNING: unsupported operating system ║\n╚══════════════════════════════════════╝\n\nFFmpeg (playwright ffmpeg v1013)\n  Install location: /missing/ffmpeg-1013\n  Download url: https://example.test/ffmpeg.zip\n\nChrome for Testing 159.0.8154.6 (playwright chromium v1255)\n  Install location:    ${cache}\n  Download url:        https://example.test/chrome-linux64.zip\n`,
  )
}

test('gathers configured, Node, Chromium, and MCP facts through the setup runner', () => {
  const root = mkdtempSync(join(tmpdir(), 'browser-tools-gather-'))
  roots.push(root)
  const environment = { BOTTEGA_CONFIG_HOME: join(root, 'config') }
  const machine = {
    nodePath: '/bin/node',
    nodeVersion: 'v20.18.0',
    npxPath: '/bin/npx',
    claudeBin: '/bin/claude',
    platform: 'darwin' as const,
  }
  const installed = browserRunner({ installed: true, registration: browserToolsServer(false) })

  expect(gatherBrowserToolsPlanFact(machine, environment, installed.runner)).toMatchObject({
    enabled: false,
    node: { state: 'ok', version: 'v20.18.0' },
    chromium: 'unknown',
    libraries: { state: 'not-applicable', missing: null },
    mcp: 'registered',
  })

  setMachineValue('machine.browser_tools', 'on', environment)
  expect(gatherBrowserToolsPlanFact(machine, environment, installed.runner).chromium).toBe(
    'installed',
  )
  const missing = browserRunner({ installed: false, registration: browserToolsServer(false) })
  expect(gatherBrowserToolsPlanFact(machine, environment, missing.runner).chromium).toBe('missing')
  const unknown = browserRunner({ installed: 'unknown', registration: browserToolsServer(false) })
  expect(gatherBrowserToolsPlanFact(machine, environment, unknown.runner).chromium).toBe('unknown')
})

test('Chromium inspection ignores an earlier FFmpeg location and requires its completion marker', () => {
  const root = mkdtempSync(join(tmpdir(), 'browser-tools-inspect-'))
  roots.push(root)
  const environment = { BOTTEGA_CONFIG_HOME: join(root, 'config') }
  setMachineValue('machine.browser_tools', 'on', environment)
  const machine = {
    nodePath: '/bin/node',
    nodeVersion: 'v20.18.0',
    npxPath: '/bin/npx',
    claudeBin: '/bin/claude',
    platform: 'darwin' as const,
  }
  const complete = browserRunner({ installed: true, registration: browserToolsServer(false) })
  expect(gatherBrowserToolsPlanFact(machine, environment, complete.runner).chromium).toBe(
    'installed',
  )
  const incomplete = browserRunner({
    installed: 'incomplete',
    registration: browserToolsServer(false),
  })
  expect(gatherBrowserToolsPlanFact(machine, environment, incomplete.runner).chromium).toBe(
    'missing',
  )
  const absentBlock = browserRunner({
    installed: 'no-chromium-block',
    registration: browserToolsServer(false),
  })
  expect(gatherBrowserToolsPlanFact(machine, environment, absentBlock.runner).chromium).toBe(
    'unknown',
  )
})

test('apply installs Chrome for Testing and the exact sandboxed MCP registration', () => {
  const fake = browserRunner({ installed: false, registration: null })
  expect(applyBrowserTools('/bin/claude', true, fake.runner)).toEqual({
    status: 'applied',
    message: null,
  })
  expect(fake.calls).toContainEqual([
    'npx',
    '-y',
    `@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`,
    'install-browser',
    'chrome-for-testing',
    '--no-shell',
  ])
  expect(fake.calls).toContainEqual([
    '/bin/claude',
    'mcp',
    'add',
    '--scope',
    'user',
    'playwright',
    '--',
    'npx',
    '-y',
    `@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`,
    '--headless',
    '--browser',
    'chromium',
    '--isolated',
    '--no-sandbox',
  ])
  expect(fake.registration()).toEqual(browserToolsServer(true))
})

test('re-apply is unchanged and setup-owned version drift is re-registered', () => {
  const same = browserRunner({ installed: true, registration: browserToolsServer(false) })
  expect(applyBrowserTools('/bin/claude', false, same.runner).status).toBe('unchanged')
  expect(same.calls.some((argv) => argv[2] === 'add' || argv[2] === 'remove')).toBe(false)

  const old = browserToolsServer(false)
  old.args[1] = '@playwright/mcp@0.0.1'
  const drift = browserRunner({ installed: true, registration: old })
  expect(applyBrowserTools('/bin/claude', false, drift.runner).status).toBe('applied')
  expect(drift.calls.some((argv) => argv[2] === 'remove')).toBe(true)
  expect(drift.registration()).toEqual(browserToolsServer(false))
})

test('apply leaves Chromium alone when its install state is unknown', () => {
  const fake = browserRunner({ installed: 'unknown', registration: browserToolsServer(false) })
  expect(applyBrowserTools('/bin/claude', false, fake.runner)).toEqual({
    status: 'unchanged',
    message: 'Chromium install state could not be established; Chromium was left unchanged',
  })
  expect(fake.calls).not.toContainEqual(browserToolsInstallArgv())
})

test('apply never replaces a foreign registration', () => {
  const foreign = browserRunner({
    installed: false,
    registration: { name: 'playwright', command: 'foreign', args: ['serve'] },
  })
  expect(applyBrowserTools('/bin/claude', false, foreign.runner)).toEqual({
    status: 'unchanged',
    message: 'existing playwright registration kept',
  })
  expect(foreign.registration()).toEqual({
    name: 'playwright',
    command: 'foreign',
    args: ['serve'],
  })
  expect(foreign.calls.some((argv) => argv[2] === 'remove' || argv[2] === 'add')).toBe(false)
  expect(existsSync(foreign.cache)).toBe(false)
})

test('remove keeps the browser cache and leaves a foreign registration untouched', () => {
  const foreign = browserRunner({
    installed: true,
    registration: { name: 'playwright', command: 'foreign', args: ['serve'] },
  })
  expect(removeBrowserTools('/bin/claude', foreign.runner)).toEqual({
    status: 'unchanged',
    message: 'browser cache kept',
  })
  expect(foreign.registration()?.command).toBe('foreign')
  expect(foreign.calls.some((argv) => argv[2] === 'remove')).toBe(false)

  const owned = browserRunner({ installed: true, registration: browserToolsServer(true) })
  expect(removeBrowserTools('/bin/claude', owned.runner)).toEqual({
    status: 'applied',
    message: 'browser cache kept',
  })
  expect(owned.registration()).toBeNull()
  expect(existsSync(owned.cache)).toBe(true)
})
