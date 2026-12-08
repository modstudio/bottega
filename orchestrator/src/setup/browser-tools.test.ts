import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  applyBrowserTools,
  type BrowserToolsPlanFact,
  browserToolsInstallArgv,
  browserToolsLibraryFix,
  browserToolsNotices,
  browserToolsServer,
  decideBrowserToolsPlan,
  dependencyPackages,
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

test('planner keeps opt-out inert, blocks install without Node, and removes only owned residue', () => {
  expect(
    decideBrowserToolsPlan(fact({ enabled: false, mcp: 'missing', registrationOwned: false })),
  ).toBeNull()
  expect(decideBrowserToolsPlan(fact({ node: { state: 'missing', version: null } }))).toBeNull()
  expect(decideBrowserToolsPlan(fact())).toBeNull()
  expect(decideBrowserToolsPlan(fact({ sandboxRestricted: true, chromium: 'missing' }))).toEqual({
    kind: 'install',
    claudeBin: '/bin/claude',
    sandboxRestricted: true,
  })
  expect(decideBrowserToolsPlan(fact({ enabled: false }))).toEqual({
    kind: 'remove',
    claudeBin: '/bin/claude',
  })
  expect(
    decideBrowserToolsPlan(fact({ enabled: false, mcp: 'drifted', registrationOwned: false })),
  ).toBeNull()
})

test('a missing sandbox sysctl is unrestricted while unreadable values stay unknown', () => {
  const root = mkdtempSync(join(tmpdir(), 'browser-tools-sandbox-'))
  roots.push(root)
  expect(sandboxRestriction('linux', join(root, 'missing'))).toBe(false)
  const sysctl = join(root, 'sysctl')
  writeFileSync(sysctl, 'unexpected\n')
  expect(sandboxRestriction('linux', sysctl)).toBeNull()
})

test('enabled Linux notices name the Node and exact root library remedies', () => {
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
      message:
        'browser tools found an existing local-scope playwright registration (custom serve)',
      fix: 'claude mcp remove playwright, then re-run bottega machine setup apply',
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

function browserRunner(input: { installed: boolean; registration: McpRegistration | null }): {
  runner: SetupCommandRunner
  calls: string[][]
  cache: string
  registration: () => McpRegistration | null
} {
  const root = mkdtempSync(join(tmpdir(), 'browser-tools-'))
  roots.push(root)
  const cache = join(root, 'chromium_headless_shell-1248')
  if (input.installed) mkdirSync(cache)
  let registration = input.registration
  const calls: string[][] = []
  const runner: SetupCommandRunner = (argv) => {
    calls.push(argv)
    if (argv.includes('--dry-run') && argv.includes('install')) {
      return result(`Install location: ${cache}`)
    }
    if (argv[0] === 'npx' && argv.includes('install') && argv.includes('--only-shell')) {
      mkdirSync(cache, { recursive: true })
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

test('apply installs the matching shell and exact sandboxed MCP registration', () => {
  const fake = browserRunner({ installed: false, registration: null })
  expect(applyBrowserTools('/bin/claude', true, fake.runner)).toEqual({
    status: 'applied',
    message: null,
  })
  expect(fake.calls).toContainEqual(browserToolsInstallArgv())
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
