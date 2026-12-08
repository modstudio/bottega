// concern: browser-tools-doctor
/** Diagnoses the setup-owned Playwright MCP browser integration. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { cliVersionAt } from '../agent/cli-version.ts'
import {
  BROWSER_TOOLS_NODE_MINIMUM,
  type BrowserToolsPlanFact,
  browserToolsInstallArgv,
  browserToolsLibraryFix,
  gatherBrowserToolsPlanFact,
} from '../setup/browser-tools.ts'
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
  if (fact.node.state !== 'ok') lines.push(`  install Node ${BROWSER_TOOLS_NODE_MINIMUM} or later`)
  if (fact.chromium !== 'installed') lines.push(`  ${browserToolsInstallArgv().join(' ')}`)
  if (fact.libraries.state === 'missing' || fact.libraries.state === 'unknown') {
    lines.push(`  ${browserToolsLibraryFix()}`)
  }
  if (fact.sandboxRestricted === null) {
    lines.push(
      `  check /proc/sys/kernel/apparmor_restrict_unprivileged_userns, then re-run ${PLATFORM_SLUG} machine doctor`,
    )
  }
  if (fact.mcp !== 'registered') lines.push(`  ${PLATFORM_SLUG} machine setup apply`)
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
      claudeBin: Bun.which('claude', { PATH: process.env.PATH }),
      platform: process.platform,
    }),
  )
  for (const line of report.lines) presentation.log(line)
  if (report.failed) presentation.exitCode(1)
}
