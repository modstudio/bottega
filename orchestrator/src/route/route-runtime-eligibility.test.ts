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
      acpRuntimeGaps: ({ agentName }) => {
        checked.push(agentName!)
        return `ACP unavailable for ${agentName}; cleared by: ${PLATFORM_SLUG} machine setup apply`
      },
    })
    expect(rows.find((candidate) => candidate.agent === 'codex')).toMatchObject({
      eligible: false,
      why: `ACP unavailable for codex; cleared by: ${PLATFORM_SLUG} machine setup apply`,
    })
    expect(checked).toEqual(['codex'])
  } finally {
    db().query("UPDATE agent SET transport=? WHERE name='codex'").run(originalTransport.transport)
    refreshAgents()
  }
})

test('an ACP gap is the routing reason even when another policy already excluded the agent', () => {
  const agent = { ...AGENTS.codex!, defaultTransport: 'acp' as const }
  expect(
    applyRuntimeEligibility(false, 'unprobed', agent, () => 'ACP executable missing', null),
  ).toEqual({ eligible: false, why: 'ACP executable missing' })
})
