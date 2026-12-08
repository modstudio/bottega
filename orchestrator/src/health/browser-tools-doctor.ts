// concern: browser-tools-doctor
/** Diagnoses the setup-owned Playwright MCP browser integration. */

import { cliVersionAt } from '../agent/cli-version.ts'
import {
  type BrowserToolsPlanFact,
  browserToolsGuidance,
  gatherBrowserToolsPlanFact,
} from '../setup/browser-tools.ts'
import { resolveSetupClaudeMcpBin } from '../setup/setup-claude-mcp-bin.ts'
import type { DoctorReporter } from './doctor-reporter.ts'

export type BrowserToolsDoctorReport = { lines: string[]; failed: boolean }

function nodeLabel(fact: BrowserToolsPlanFact): string {
  if (fact.node.state === 'missing') return 'missing'
  if (fact.node.state === 'old') return `${fact.node.version ?? 'unknown'} (too old)`
  return fact.node.version ?? 'present'
}

function librariesLabel(fact: BrowserToolsPlanFact): string {
  if (fact.libraries.state === 'not-applicable') return 'not applicable'
  if (fact.libraries.state === 'ok') return 'ok'
  if (fact.libraries.state === 'missing') return `${fact.libraries.missing} missing`
  return 'unknown'
}

function sandboxLabel(restricted: boolean | null): string {
  if (restricted === null) return 'unknown'
  return restricted ? 'off (kernel restricts user namespaces)' : 'on'
}

export function renderBrowserToolsDoctor(fact: BrowserToolsPlanFact): BrowserToolsDoctorReport {
  if (!fact.enabled) return { lines: ['browser tools off'], failed: false }
  const lines = [
    `browser tools on · node ${nodeLabel(fact)} · chromium ${fact.chromium} · libraries ${librariesLabel(fact)} · sandbox ${sandboxLabel(fact.sandboxRestricted)} · mcp ${fact.mcp}`,
  ]
  lines.push(...browserToolsGuidance(fact, 'doctor').map(({ fix }) => `  ${fix}`))
  return {
    lines,
    failed:
      fact.node.state !== 'ok' ||
      fact.chromium !== 'installed' ||
      (fact.libraries.state !== 'ok' && fact.libraries.state !== 'not-applicable') ||
      fact.sandboxRestricted === null ||
      fact.mcp !== 'registered',
  }
}

export function reportBrowserToolsDoctor(
  presentation: Pick<DoctorReporter, 'log' | 'exitCode'>,
): void {
  const nodePath = Bun.which('node', { PATH: process.env.PATH })
  const report = renderBrowserToolsDoctor(
    gatherBrowserToolsPlanFact({
      nodePath,
      nodeVersion: cliVersionAt(nodePath),
      npxPath: Bun.which('npx', { PATH: process.env.PATH }),
      claudeBin: resolveSetupClaudeMcpBin(Bun.which('claude', { PATH: process.env.PATH })),
      platform: process.platform,
    }),
  )
  for (const line of report.lines) presentation.log(line)
  if (report.failed) presentation.exitCode(1)
}
