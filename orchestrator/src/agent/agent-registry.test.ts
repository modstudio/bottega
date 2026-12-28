import { expect, test } from 'bun:test'
import { db } from '../database/db.ts'
import { job, jobContextBudget, OUTPUT_RESERVE, PROMPT_BYTES_PER_TOKEN } from '../jobs/jobs.ts'
import {
  type AgentRow,
  addAgent,
  agentRowDeclaration,
  GOOSE_CONTEXT_CEILING,
  GOOSE_MAX_OUTPUT_TOKENS,
  GOOSE_READING_MAX_TURNS,
  gooseContextLimit,
  gooseContextManagementEnvironment,
  identityChangeProbeAttempts,
  removeAgent,
  rowAgent,
  setAgent,
} from './agent-registry.ts'
import { type Agent, assertResumableAgent } from './agents.ts'

function codexRow(probeResult: unknown): AgentRow {
  const row = db().query("SELECT * FROM agent WHERE name = 'codex'").get() as AgentRow
  return { ...row, probe_result: JSON.stringify(probeResult) }
}

function gooseRow(contextTokens?: number, compacts?: boolean): AgentRow {
  const row = codexRow({ ok: true })
  const { contextTokens: _contextTokens, ...caps } = JSON.parse(row.caps)
  return {
    ...row,
    harness: 'goose',
    model: 'fixture-model',
    base_url: 'http://fixture.invalid/v1',
    caps: JSON.stringify({
      ...caps,
      ...(contextTokens === undefined ? {} : { contextTokens }),
      ...(compacts === undefined ? {} : { compacts }),
    }),
  }
}

const DEEP_JOB_TOKENS = job('review-lens').contextTokens
const DEEP_JOB_BUDGET = DEEP_JOB_TOKENS + OUTPUT_RESERVE
/** A prompt whose estimate is 5K tokens bigger than the job's whole budget. */
const BIG_PROMPT_TOKENS = DEEP_JOB_BUDGET + 5_000
const BIG_PROMPT_BYTES = BIG_PROMPT_TOKENS * PROMPT_BYTES_PER_TOKEN

test('successive identity changes keep a flat serializable probe history', () => {
  const first = identityChangeProbeAttempts({ harness: 'codex', ok: true }, 'codex')
  const storedAfterProbe = JSON.parse(
    JSON.stringify({ harness: 'goose', ok: true, attempts: first }),
  )
  const second = identityChangeProbeAttempts(storedAfterProbe, 'goose')

  expect(() => JSON.stringify(second)).not.toThrow()
  expect(second).toHaveLength(2)
  expect(second.every((attempt) => !Object.hasOwn(attempt.result, 'attempts'))).toBe(true)
})

test('an identity change does not record a pending probe result as an attempt', () => {
  const attempts = [{ harness: 'codex', result: { harness: 'codex', ok: true } }]
  const pending = { ok: false, pendingIdentity: { harness: 'goose' }, attempts }

  expect(identityChangeProbeAttempts(pending, 'codex')).toEqual(attempts)
})

test('the Goose context ceiling preserves its measured pre-regression value', () => {
  expect(GOOSE_CONTEXT_CEILING).toBe(128_000)
})

test('the Goose output cap preserves its measured value', () => {
  expect(GOOSE_MAX_OUTPUT_TOKENS).toBe(32_768)
})

test('a review lens on a wide served window runs at the Goose context ceiling', () => {
  expect(gooseContextLimit(200_000, DEEP_JOB_TOKENS, null)).toBe(GOOSE_CONTEXT_CEILING)
})

test('a job budget below the Goose context ceiling remains the working limit', () => {
  const errandTokens = job('file-question').contextTokens
  expect(gooseContextLimit(200_000, errandTokens, null)).toBe(jobContextBudget(errandTokens))
})

test('a served window smaller than the Goose context ceiling caps the limit', () => {
  expect(gooseContextLimit(65_536, DEEP_JOB_TOKENS, null)).toBe(65_536)
})

test('no served window leaves the Goose working limit', () => {
  expect(gooseContextLimit(null, DEEP_JOB_TOKENS, null)).toBe(GOOSE_CONTEXT_CEILING)
})

test('a prompt larger than the ceiling raises the limit by its estimate, capped by the window', () => {
  expect(gooseContextLimit(1_048_576, DEEP_JOB_TOKENS, BIG_PROMPT_BYTES)).toBe(
    BIG_PROMPT_TOKENS + OUTPUT_RESERVE,
  )
  const narrow = BIG_PROMPT_TOKENS + 1_000
  expect(gooseContextLimit(narrow, DEEP_JOB_TOKENS, BIG_PROMPT_BYTES)).toBe(narrow)
})

test('no job leaves the Goose context limit unset', () => {
  expect(gooseContextLimit(200_000, null, BIG_PROMPT_BYTES)).toBeNull()
})

test('a goose row without a declared context window keeps the goose default', () => {
  const env = rowAgent(gooseRow()).env?.()
  expect(env).not.toHaveProperty('GOOSE_CONTEXT_LIMIT')
  expect(env).not.toHaveProperty('GOOSE_MAX_TURNS')
  expect(env).toMatchObject({
    GOOSE_MAX_TOKENS: String(GOOSE_MAX_OUTPUT_TOKENS),
    GOOSE_PROVIDER: 'openai',
  })
})

test('a Goose row without a base URL keeps its own provider and still carries the output cap', () => {
  expect(rowAgent({ ...gooseRow(), base_url: null }).env?.()).toEqual({
    GOOSE_MAX_TOKENS: String(GOOSE_MAX_OUTPUT_TOKENS),
  })
})

test('a Goose row with request settings selects its per-run provider', () => {
  const goose = rowAgent({
    ...gooseRow(200_000),
    request_settings: '{"provider":{"ignore":["Morph"]}}',
  })
  expect(goose.env?.(DEEP_JOB_TOKENS)?.GOOSE_PROVIDER).toBe('codex')
  expect(goose.env?.()).toMatchObject({
    GOOSE_PROVIDER: 'codex',
    GOOSE_CONTEXT_LIMIT: String(GOOSE_CONTEXT_CEILING),
    GOOSE_MAX_TOKENS: String(GOOSE_MAX_OUTPUT_TOKENS),
  })
})

test('a Goose row that cannot compact uses its served window with compaction disabled', () => {
  const env = rowAgent(gooseRow(1_000_000, false)).env?.(DEEP_JOB_TOKENS, null, false)
  expect(env).toMatchObject({
    GOOSE_CONTEXT_LIMIT: '1000000',
    GOOSE_AUTO_COMPACT_THRESHOLD: '0',
    GOOSE_TOOL_PAIR_SUMMARIZATION: 'false',
  })
})

test.each([true, undefined])(
  'a Goose row whose compacts capability is %s keeps the ceilinged launch environment',
  (compacts) => {
    expect(
      gooseContextManagementEnvironment({
        compacts,
        servedWindow: 1_000_000,
        jobContextTokens: DEEP_JOB_TOKENS,
        promptBytes: null,
      }),
    ).toEqual({ GOOSE_CONTEXT_LIMIT: String(GOOSE_CONTEXT_CEILING) })
  },
)

test('a Goose reading job sets the turn ceiling; a writing job and a non-Goose row do not', () => {
  const goose = rowAgent(gooseRow(200_000))
  const reading = Boolean(job('review-lens').needs.writesRepo)
  const writing = Boolean(job('implement').needs.writesRepo)
  expect(goose.env?.(job('review-lens').contextTokens, null, reading)).toMatchObject({
    GOOSE_MAX_TURNS: String(GOOSE_READING_MAX_TURNS),
  })
  expect(goose.env?.(job('implement').contextTokens, null, writing)).not.toHaveProperty(
    'GOOSE_MAX_TURNS',
  )
  expect(
    rowAgent({ ...gooseRow(200_000), harness: 'codex' }).env?.(
      job('review-lens').contextTokens,
      null,
      reading,
    ),
  ).not.toHaveProperty('GOOSE_MAX_TURNS')
})

test('a probe result with no ok verdict is unknown', () => {
  expect(rowAgent(codexRow({ source: 'legacy' })).probePassed).toBeNull()
})

test('an explicit null probe verdict is unknown', () => {
  expect(rowAgent(codexRow({ ok: null })).probePassed).toBeNull()
})

test('an explicit false probe verdict is not passed', () => {
  expect(rowAgent(codexRow({ ok: false })).probePassed).toBe(false)
})

test('an explicit true probe verdict is passed', () => {
  expect(rowAgent(codexRow({ ok: true })).probePassed).toBe(true)
})

test('a registered agent is created with a version-seven record id', () => {
  addAgent('identity-fixture', {
    harness: 'codex',
    backend: 'vendor',
    model: 'fixture',
  })
  const row = db().query("SELECT record_id FROM agent WHERE name='identity-fixture'").get() as {
    record_id: string
  }
  expect(row.record_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/)
})

test('setting a context window marks caps declared without rewriting probe authority', () => {
  const name = 'declared-context-set-fixture'
  addAgent(name, { harness: 'codex', backend: 'vendor', model: 'fixture' })
  try {
    db()
      .query('UPDATE agent SET probe_result=? WHERE name=?')
      .run(JSON.stringify({ ok: true, contextSource: 'harness' }), name)

    const row = setAgent(name, { contextTokens: 200_000 })

    expect(JSON.parse(row.caps)).toMatchObject({
      contextTokens: 200_000,
      contextDeclared: true,
    })
    expect(JSON.parse(row.probe_result!).contextSource).toBe('harness')
    expect(agentRowDeclaration(row).contextTokens).toBe(200_000)
  } finally {
    removeAgent(name)
  }
})

test('an explicit window stays declared and shared through an identity change', () => {
  const name = 'declared-context-identity-fixture'
  addAgent(name, { harness: 'codex', backend: 'vendor', model: 'before' })
  try {
    const row = setAgent(name, { model: 'after', contextTokens: 200_000 })

    expect(JSON.parse(row.caps)).toMatchObject({
      contextTokens: 200_000,
      contextDeclared: true,
    })
    expect(agentRowDeclaration(row).contextTokens).toBe(200_000)
  } finally {
    removeAgent(name)
  }
})

test('a probed declared window stays shared through a model-only identity change', () => {
  const name = 'probed-declared-context-identity-fixture'
  addAgent(name, {
    harness: 'codex',
    backend: 'vendor',
    model: 'before',
    contextTokens: 200_000,
  })
  try {
    db()
      .query('UPDATE agent SET probe_result=? WHERE name=?')
      .run(JSON.stringify({ ok: true, contextSource: 'declared' }), name)

    const row = setAgent(name, { model: 'after' })

    expect(agentRowDeclaration(row).contextTokens).toBe(200_000)
  } finally {
    removeAgent(name)
  }
})

test('a model-only change on the codex cli row keeps its declared abilities and resets observed ones', () => {
  const name = 'declared-abilities-identity-fixture'
  addAgent(name, { harness: 'codex', backend: 'vendor', model: 'before', transport: 'cli' })
  try {
    db()
      .query('UPDATE agent SET caps=? WHERE name=?')
      .run(codexRow({ ok: true }).caps, name)

    const caps = JSON.parse(setAgent(name, { model: 'after' }).caps)

    expect(caps).toMatchObject({
      writesRepo: true,
      resumable: true,
      readsRepo: false,
      mcp: false,
      schema: false,
    })
    expect(JSON.parse(setAgent(name, { model: 'acp', transport: 'acp' }).caps)).toMatchObject({
      writesRepo: false,
      resumable: false,
    })
  } finally {
    removeAgent(name)
  }
})

test('a never-probed adopted window stays shared through a model-only identity change', () => {
  const name = 'unprobed-declared-context-identity-fixture'
  addAgent(name, {
    harness: 'codex',
    backend: 'vendor',
    model: 'before',
    contextTokens: 200_000,
  })
  try {
    const row = setAgent(name, { model: 'after' })

    expect(agentRowDeclaration(row).contextTokens).toBe(200_000)
  } finally {
    removeAgent(name)
  }
})

test('a resumable ACP registry row loads with its session/load adapter facility', () => {
  const row = codexRow({ ok: true })
  const caps = { ...JSON.parse(row.caps), resumable: true }
  const loaded = rowAgent({ ...row, caps: JSON.stringify(caps), transport: 'acp' })
  expect(loaded.acpSessionLoad).toBe(true)
  expect(() => assertResumableAgent(row.name, loaded, false)).not.toThrow()
})

test('a CLI row cannot claim resumable without resume argv and a session id source', () => {
  const row = codexRow({ ok: true })
  const caps = { ...JSON.parse(row.caps), resumable: true }
  const loaded = rowAgent({ ...row, caps: JSON.stringify(caps), transport: 'cli' })
  const invalid = {
    ...loaded,
    resumeArgv: undefined,
    mintSession: undefined,
    readSession: undefined,
  }
  expect(() => assertResumableAgent(row.name, invalid as Agent, false)).toThrow('no resumeArgv')
})
