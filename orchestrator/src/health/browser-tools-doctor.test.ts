import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { BrowserToolsPlanFact } from '../setup/browser-tools.ts'
import {
  browserToolsLibraryFix,
  PLAYWRIGHT_MCP_BUNDLED_PLAYWRIGHT_VERSION,
} from '../setup/browser-tools.ts'
import { renderBrowserToolsDoctor } from './browser-tools-doctor.ts'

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

test('renders every healthy browser-tools state on one line', () => {
  expect(renderBrowserToolsDoctor(fact())).toEqual({
    lines: [
      'browser tools on · node 20.18.0 · chromium installed · libraries ok · sandbox on · mcp registered',
    ],
    failed: false,
  })
})

test('restricted kernels name the deliberate sandbox state without failing', () => {
  expect(renderBrowserToolsDoctor(fact({ sandboxRestricted: true }))).toEqual({
    lines: [
      'browser tools on · node 20.18.0 · chromium installed · libraries ok · sandbox off (kernel restricts user namespaces) · mcp registered',
    ],
    failed: false,
  })
})

test('renders a fix for each failing browser-tools part', () => {
  const report = renderBrowserToolsDoctor(
    fact({
      node: { state: 'missing', version: null },
      chromium: 'missing',
      libraries: { state: 'missing', missing: 15 },
      sandboxRestricted: null,
      mcp: 'drifted',
      registrationOwned: false,
    }),
  )
  expect(report.lines).toEqual([
    'browser tools on · node missing · chromium missing · libraries 15 missing · sandbox unknown · mcp drifted',
    '  install Node 20 or later',
    `  ${browserToolsLibraryFix()}`,
    `  check /proc/sys/kernel/apparmor_restrict_unprivileged_userns, then re-run ${PLATFORM_SLUG} machine doctor`,
    `  ${PLATFORM_SLUG} machine setup apply`,
  ])
  expect(report.failed).toBe(true)
})

test('renders the exact dry-run probe when Chromium state is unknown', () => {
  expect(renderBrowserToolsDoctor(fact({ chromium: 'unknown' })).lines).toEqual([
    'browser tools on · node 20.18.0 · chromium unknown · libraries ok · sandbox on · mcp registered',
    `  npx -y playwright@${PLAYWRIGHT_MCP_BUNDLED_PLAYWRIGHT_VERSION} install chromium --only-shell --dry-run, then re-run ${PLATFORM_SLUG} machine doctor`,
  ])
})

test('reports an opted-out integration without failure', () => {
  expect(renderBrowserToolsDoctor(fact({ enabled: false }))).toEqual({
    lines: ['browser tools off'],
    failed: false,
  })
})

test('MCP remedies name the condition setup can actually clear', () => {
  expect(
    renderBrowserToolsDoctor(fact({ claudeBin: null, mcp: 'missing', registrationOwned: false }))
      .lines,
  ).toEqual([
    'browser tools on · node 20.18.0 · chromium installed · libraries ok · sandbox on · mcp missing',
    '  install Claude Code',
  ])
  expect(
    renderBrowserToolsDoctor(
      fact({ mcp: 'unreadable', mcpDetail: 'parse failure: invalid Claude MCP arguments' }),
    ).lines,
  ).toEqual([
    'browser tools on · node 20.18.0 · chromium installed · libraries ok · sandbox on · mcp unreadable',
    `  claude mcp get playwright, then re-run ${PLATFORM_SLUG} machine setup apply`,
  ])
  expect(
    renderBrowserToolsDoctor(
      fact({
        mcp: 'foreign',
        mcpDetail: 'user-scope playwright registration (custom serve)',
        registrationOwned: false,
      }),
    ).lines,
  ).toEqual([
    'browser tools on · node 20.18.0 · chromium installed · libraries ok · sandbox on · mcp foreign',
    `  claude mcp remove playwright, then re-run ${PLATFORM_SLUG} machine setup apply`,
  ])
})
