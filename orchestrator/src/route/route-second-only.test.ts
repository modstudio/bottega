import { beforeEach, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { seedNeutralCodexQuotaReading } from '../../test/fixtures/store.ts'
import { refreshAgents } from '../agent/agent-registry.ts'
import { db } from '../database/db.ts'
import { pick } from './route.ts'

const READY = { acpRuntimeGaps: () => null }

beforeEach(() => seedNeutralCodexQuotaReading())

test('a second-only agent is routed for a second opinion and never for a first review', () => {
  const rows = db()
    .query(
      'SELECT name,enabled,disabled_reason,jobs,transport,probed_at,second_only FROM agent ORDER BY name',
    )
    .all() as {
    name: string
    enabled: number
    disabled_reason: string | null
    jobs: string | null
    transport: string
    probed_at: string | null
    second_only: number
  }[]
  const route = (agent?: string, models?: string[], job = 'review-lens') =>
    pick(job, agent, 0, false, null, { ...READY, models })
  try {
    db().query("UPDATE agent SET enabled=0,disabled_reason='second-only routing test'").run()
    db()
      .query(
        "UPDATE agent SET enabled=1,disabled_reason=NULL,jobs=?,transport='cli',probed_at=? WHERE name='codex'",
      )
      .run(JSON.stringify(['review-lens', 'diagnose']), new Date().toISOString())
    refreshAgents()
    expect(route()).toMatchObject({ agent: 'codex' })

    db().query("UPDATE agent SET second_only=1 WHERE name='codex'").run()
    refreshAgents()
    expect(() => route()).toThrow(`${PLATFORM_SLUG} agent set codex --second-only false`)
    expect(route(undefined, ['first-reviewer-model'])).toMatchObject({ agent: 'codex' })
    expect(() => route(undefined, ['first-reviewer-model'], 'diagnose')).toThrow(
      '--second-only false',
    )
    expect(route('codex')).toEqual({ agent: 'codex', reason: 'explicit --agent' })
  } finally {
    const restore = db().query(
      'UPDATE agent SET enabled=?,disabled_reason=?,jobs=?,transport=?,probed_at=?,second_only=? WHERE name=?',
    )
    for (const row of rows) {
      restore.run(
        row.enabled,
        row.disabled_reason,
        row.jobs,
        row.transport,
        row.probed_at,
        row.second_only,
        row.name,
      )
    }
    refreshAgents()
  }
})
