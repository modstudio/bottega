import { beforeEach, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { seedNeutralCodexQuotaReading } from '../../test/fixtures/store.ts'
import { AGENTS, refreshAgents } from '../agent/agent-registry.ts'
import { db } from '../database/db.ts'
import { candidates } from './route.ts'
import { applyRuntimeEligibility } from './route-runtime-eligibility.ts'

beforeEach(() => seedNeutralCodexQuotaReading())

test('ACP readiness excludes only ACP-default agents with the shared gap reason', () => {
  const originalTransport = db().query("SELECT transport FROM agent WHERE name='codex'").get() as {
    transport: 'cli' | 'acp'
  }
  try {
    db().query("UPDATE agent SET transport='acp' WHERE name='codex'").run()
    refreshAgents()
    const checked: string[] = []
    const rows = candidates('summarize', 0, {
      acpRuntimeGaps: (opts) => {
        checked.push(opts?.agentName ?? '(missing)')
        return `ACP unavailable for ${opts?.agentName}\ncleared by: ${PLATFORM_SLUG} machine setup apply`
      },
    })
    const codex = rows.find((candidate) => candidate.agent === 'codex')
    expect(codex).toMatchObject({
      eligible: false,
      why: `ACP unavailable for codex; cleared by: ${PLATFORM_SLUG} machine setup apply`,
    })
    expect(codex?.why).not.toContain('\n')
    expect(codex?.why).toContain('cleared by:')
    expect(checked).toEqual(['codex'])
  } finally {
    db().query("UPDATE agent SET transport=? WHERE name='codex'").run(originalTransport.transport)
    refreshAgents()
  }
})

test('an earlier exclusion remains the routing reason without consulting ACP readiness', () => {
  const agent = { ...AGENTS.codex!, defaultTransport: 'acp' as const }
  const checked: string[] = []
  expect(
    applyRuntimeEligibility(
      false,
      'unprobed',
      agent,
      (opts) => {
        checked.push(opts?.agentName ?? '(missing)')
        return 'ACP executable missing'
      },
      null,
    ),
  ).toEqual({ eligible: false, why: 'unprobed' })
  expect(checked).toEqual([])
})
