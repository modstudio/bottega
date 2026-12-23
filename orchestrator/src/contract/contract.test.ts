import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG, WORKER_MCP_SERVER_NAME } from '../../../shared/brand.ts'
import { WORKER_READ_TOOLS } from '../../../shared/worker-read-tools.ts'
import { workerReply } from '../../test/fixtures/replies.ts'
import { detectBlockers } from '../failure/failure.ts'
import { JOBS } from '../jobs/jobs.ts'
import { GENERIC_QUESTION_TOKENS } from '../outcome.ts'
import { resolvePhasedRecipe } from '../recipe/phased-recipe.ts'
import { recipeServiceFacts } from '../recipe/tracked-recipe.ts'
import {
  bindTreeServiceInstruction,
  CHANGE_GUIDE_INSTRUCTION,
  hasRealQuestions,
  ISSUE_WORKER_SCHEMA,
  missingDeclaredDeliverables,
  NO_REPO_PREAMBLE,
  packResumePrompt,
  parseReaderReply,
  parseWorkerReply,
  READER_SCHEMA,
  REPLY_INSTANCE_INSTRUCTION,
  REVIEW_SCHEMA,
  readerDeliverablesInstruction,
  realQuestions,
  renderTreeServiceInstruction,
  replyFileInstruction,
  repositoryReaderPreamble,
  resolveReplyDialect,
  TEXT_REPLY_SCHEMA,
  WORKER_SCHEMA,
  type WorkerReply,
  workerPreamble,
} from './contract.ts'
import { parseWorkerReplyWithCount, VERIFY_CLAIM_SCHEMA } from './contract-reply.ts'
import { valueMatchesReplySchema } from './contract-reply-validator.ts'

test('reply contract names absolute scratch files without a shell variable', () => {
  const scratch = '/var/tmp/orch/runs/42/scratch'
  const instruction = replyFileInstruction('WORKER_SCHEMA', scratch)
  expect(instruction).toContain(`${scratch}/reply.json`)
  expect(instruction).toContain(`${scratch}/progress.json`)
  expect(instruction).not.toContain('$BOTTEGA_SCRATCH')
})

test('the reply contract tells the worker to write an instance', () => {
  expect(replyFileInstruction('WORKER_SCHEMA', '/var/tmp/orch/scratch')).toContain(
    REPLY_INSTANCE_INSTRUCTION,
  )
})

test('the harness worker preamble offers only the durable question path', () => {
  const preamble = workerPreamble('implement', true)
  expect(preamble).toContain('DURABLE QUESTION PATH')
  expect(preamble).toContain('durable run answer path')
  expect(preamble).not.toContain('NON-BLOCKING MESSAGES')
  expect(preamble).not.toContain('live orchestrator tools are available')
})

test(`the live worker pack directs hosted reads through ${WORKER_MCP_SERVER_NAME}`, () => {
  const preamble = workerPreamble('implement', false)
  expect(preamble).toContain(WORKER_MCP_SERVER_NAME)
  for (const tool of Object.values(WORKER_READ_TOOLS)) expect(preamble).toContain(tool)
})

test('a declared-service instruction sits beside the sandbox networking instruction', () => {
  const recipe = resolvePhasedRecipe(
    {
      stack: 'bun',
      phases: {
        start: {
          services: [
            {
              name: 'web',
              run: { command: 'bun', args: ['run', 'dev'] },
              ports: ['web'],
              ready: { tcp: 'web' },
            },
          ],
        },
      },
    },
    {
      platform: 'linux',
      inferredStack: null,
      bunLock: false,
      bunLockb: false,
      composerLock: false,
      packageLock: false,
      composeFile: null,
      phpLine: null,
      uid: 501,
      gid: 20,
      composerCacheDir: '/state/composer-cache',
    },
  )
  const instruction = renderTreeServiceInstruction(
    recipeServiceFacts({
      source: { path: 'recipe.json', commit: 'abc' },
      recipe,
      allocations: { index: 1, ports: { web: 44001 }, databases: {}, strings: {} },
    }),
  )
  const bound = bindTreeServiceInstruction(workerPreamble('implement'), instruction)
  expect(bound).toContain(`never report a check you could not run as passing.\n\n${instruction}`)
})

test('reader preambles direct temporary and escaped writes', () => {
  for (const preamble of [repositoryReaderPreamble(false), NO_REPO_PREAMBLE]) {
    expect(preamble).toContain('Temporary files go in $TMPDIR, which is removed with the run')
    expect(preamble).toContain('written elsewhere in files_written')
  }
})

const baseWorkerReply = {
  status: 'done',
  summary: 'done',
  files_changed: null,
  change_guide: null,
  questions: null,
  deviations: null,
  tests: null,
  blockers: null,
}

describe('worker change guide', () => {
  test('keeps the authored reading order', () => {
    const changeGuide = [
      {
        files: ['orchestrator/src/contract/contract.ts'],
        explanation: 'Defines the contract.',
        verify: 'The field is required.',
      },
      {
        files: ['orchestrator/src/contract/contract.test.ts'],
        explanation: 'Exercises the contract.',
        verify: 'Malformed steps are rejected.',
      },
    ]
    expect(
      parseWorkerReply(JSON.stringify({ ...baseWorkerReply, change_guide: changeGuide })),
    ).toMatchObject({ change_guide: changeGuide })
  })

  test.each(['files', 'explanation', 'verify'] as const)('rejects a step missing %s', (part) => {
    const step = {
      files: ['orchestrator/src/contract/contract.ts'],
      explanation: 'Defines the contract.',
      verify: 'The field is required.',
    }
    const { [part]: _missing, ...malformed } = step
    expect(
      parseWorkerReply(JSON.stringify({ ...baseWorkerReply, change_guide: [malformed] })),
    ).toBeNull()
  })

  test('accepts null and rejects an absent guide', () => {
    expect(parseWorkerReply(JSON.stringify(baseWorkerReply))?.change_guide).toBeNull()
    const { change_guide: _missing, ...withoutGuide } = baseWorkerReply
    expect(parseWorkerReply(JSON.stringify(withoutGuide))).toBeNull()
  })
})

describe('resumed change guide contract', () => {
  test('a writing resume without its original spec still carries the guide rule', () => {
    const prompt = packResumePrompt('implement', 'Continue.', null)
    expect(prompt).toContain(CHANGE_GUIDE_INSTRUCTION)
  })

  test('a non-writing resume does not gain the guide rule', () => {
    expect(packResumePrompt('file-question', 'Continue.', null)).toBe('Continue.')
    expect(packResumePrompt('file-question', 'Continue.', 'Original.')).not.toContain(
      CHANGE_GUIDE_INSTRUCTION,
    )
  })
})

const issueWorkerReply = {
  ...baseWorkerReply,
  outcome: 'fixed',
  cause_location: 'orch-code',
  cause_matched_report: true,
  established_cause: 'cause',
  reproduction: { command: 'bun test', base_commit: 'abc123', environment: 'test', seed: null },
  before: 'red',
  after: 'green',
  plain_gate: 'pass',
  worker_gate: 'pass',
  blast_radius: 'one path',
  branch: 'DEV-462-test',
  not_established: '',
}

const reviewReply = {
  findings: [],
  provenance: {
    reviewed_commit: 'abcdef1234567890abcdef1234567890abcdef12',
    standards_read: [],
    model_used: 'test',
    files_covered: ['contract.ts'],
    commands_run: [],
    mcp_tools: [],
    docs_read: [],
    could_not_verify: [],
    substitutes: [],
    canon_source: 'live database',
  },
}

const readerReply = {
  deliverables: [{ name: 'answer', status: 'delivered', content: 'done' }],
  narrative: null,
  files_written: null,
}

const verifyClaimReply = {
  verdict: 'true',
  provenance: { canon_source: 'live database' },
}

describe('reply dialect resolution', () => {
  test('resolves one dialect for every registered job', () => {
    const expected = {
      'file-question': 'READER_SCHEMA',
      understand: 'READER_SCHEMA',
      diagnose: 'READER_SCHEMA',
      'issue-worker': 'ISSUE_WORKER_SCHEMA',
      'review-lens': 'REVIEW_SCHEMA',
      'review-lens-inline': 'REVIEW_SCHEMA',
      safety: 'REVIEW_SCHEMA',
      craft: 'REVIEW_SCHEMA',
      'verify-claim': 'VERIFY_CLAIM_SCHEMA',
      'canon-lookup': 'text-reply',
      summarize: 'text-reply',
      brief: 'text-reply',
      implement: 'WORKER_SCHEMA',
      fix: 'WORKER_SCHEMA',
      'mcp-query': 'text-reply',
    } as const

    expect(
      Object.fromEntries(
        Object.values(JOBS).map((job) => [job.name, resolveReplyDialect(job).schemaName]),
      ),
    ).toEqual(expected)
  })

  test('each dialect uses its schema to accept its syntax and reject incompatible syntax', () => {
    const dialects = [
      { job: JOBS.implement!, schema: WORKER_SCHEMA, valid: baseWorkerReply },
      { job: JOBS['issue-worker']!, schema: ISSUE_WORKER_SCHEMA, valid: issueWorkerReply },
      { job: JOBS['review-lens']!, schema: REVIEW_SCHEMA, valid: reviewReply },
      { job: JOBS['verify-claim']!, schema: VERIFY_CLAIM_SCHEMA, valid: verifyClaimReply },
      { job: JOBS.understand!, schema: READER_SCHEMA, valid: readerReply },
      { job: JOBS.summarize!, schema: TEXT_REPLY_SCHEMA, valid: { answer: 'done' } },
    ] as const

    for (const { job, schema, valid } of dialects) {
      const dialect = resolveReplyDialect(job)
      const incompatible =
        schema === TEXT_REPLY_SCHEMA
          ? baseWorkerReply
          : schema === ISSUE_WORKER_SCHEMA
            ? baseWorkerReply
            : { answer: 'wrong dialect' }
      expect(dialect.schema).toBe(schema)
      expect(dialect.parse(JSON.stringify(valid)).reply).not.toBeNull()
      expect(dialect.parse(JSON.stringify(incompatible)).reply).toBeNull()
    }
  })

  test('inline reviews keep their repository-free provenance contract', () => {
    const inline = resolveReplyDialect(JOBS['review-lens-inline']!)
    const { reviewed_commit: _reviewedCommit, ...provenance } = reviewReply.provenance

    expect(inline.parse(JSON.stringify({ ...reviewReply, provenance })).reply).not.toBeNull()
    expect(inline.parse(JSON.stringify(reviewReply)).reply).not.toBeNull()
  })
})

test('the reader receives and echoes its ordered declared deliverables', () => {
  const names = ['per-file timing table', 'failing test name']
  expect(readerDeliverablesInstruction(names)).toContain(JSON.stringify(names))
  const reply = parseReaderReply({
    deliverables: names.map((name) => ({ name, status: 'delivered', content: 'echoed' })),
    narrative: null,
    files_written: null,
  })
  expect(reply?.deliverables.map(({ name }) => name)).toEqual(names)
  expect(missingDeclaredDeliverables(names, reply)).toEqual([])
})
test('a diagnose reply missing a deliverable is unevidenced', () => {
  expect(
    missingDeclaredDeliverables(['x'], { deliverables: [], narrative: null, files_written: null }),
  ).toEqual(['x'])
})
test('a blocked deliverable with a reason is accepted', () => {
  expect(
    missingDeclaredDeliverables(['x'], {
      deliverables: [{ name: 'x', status: 'blocked', content: 'docker.sock denied' }],
      narrative: null,
      files_written: null,
    }),
  ).toEqual([])
})
test('files_written naming scratch/reply.json survives the scratch-to-artifacts rename', () => {
  expect(
    parseReaderReply({
      deliverables: [{ name: 'answer', status: 'delivered', content: 'done' }],
      narrative: null,
      files_written: ['/tmp/scratch/reply.json'],
    })?.files_written,
  ).toEqual(['/tmp/scratch/reply.json'])
})
test(`${PLATFORM_SLUG} run start diagnose --deliverable x returns unevidenced when x is missing`, () => {
  expect(
    missingDeclaredDeliverables(
      ['x'],
      parseReaderReply({ deliverables: [], narrative: 'prose', files_written: null }),
    ),
  ).toEqual(['x'])
})

describe('a worker that stops to ask is not a worker that failed', () => {
  test('an unparseable reply is rejected rather than read as a status', () => {
    // The dangerous direction: treating "no structured reply" as success would
    // record an unverifiable change set as a completed implementation.
    expect(parseWorkerReply('I have finished the work, it all looks good.')).toBeNull()
    expect(parseWorkerReply('')).toBeNull()
  })
  test('an unknown status is not silently promoted to done', () => {
    expect(parseWorkerReply(JSON.stringify(workerReply({ status: 'partially-done' })))).toBeNull()
  })
  test('the object is recovered from prose and from a fence', () => {
    const fenced = parseWorkerReply(
      `Here is my report:\n\`\`\`json\n${JSON.stringify(workerReply())}\n\`\`\``,
    )
    expect(fenced?.status).toBe('done')
    const embedded = parseWorkerReply(
      `Result: ${JSON.stringify(
        workerReply({
          status: 'asking',
          summary: 'need a ruling',
          questions: null,
        }),
      )} — over to you`,
    )
    expect(embedded?.status).toBe('asking')
  })
  test('a schema-shaped reply keeps its optional recommendation', () => {
    const r = parseWorkerReply(
      JSON.stringify(
        workerReply({
          status: 'asking',
          summary: 'stopped',
          questions: [
            {
              question: 'one table or two?',
              options: ['one', 'two'],
              recommendation: 'two',
              why: null,
            },
          ],
        }),
      ),
    )
    expect(r?.questions?.[0]?.recommendation).toBe('two')
  })
  test('a status alone is not a worker contract', () => {
    expect(parseWorkerReply('{"status":"done"}')).toBeNull()
  })
  test('wrong-typed nested values reject the whole candidate', () => {
    expect(
      parseWorkerReply(
        JSON.stringify(
          workerReply({
            questions: [
              {
                question: 'q?',
                options: null,
                recommendation: {},
                why: null,
              },
            ],
          }),
        ),
      ),
    ).toBeNull()
  })
  test('an asking reply keeps every question with text and why', () => {
    const asking = (questions: unknown[]) =>
      parseWorkerReply(
        JSON.stringify(
          workerReply({
            status: 'asking',
            questions,
          }),
        ),
      )
    expect(
      hasRealQuestions(
        asking([
          {
            question: 'one table or two?',
            options: null,
            recommendation: null,
            why: 'the choice changes the migration',
          },
        ]),
      ),
    ).toBe(true)
    expect(
      hasRealQuestions(
        asking([
          {
            question: 'which table?',
            options: null,
            recommendation: null,
            why: '   ',
          },
        ]),
      ),
    ).toBe(false)
    for (const why of ['\u200B', '\u2060', '\u00AD', '\u200B\u2060']) {
      expect(
        hasRealQuestions(
          asking([
            {
              question: 'one table or two?',
              options: null,
              recommendation: null,
              why,
            },
          ]),
        ),
      ).toBe(false)
    }
    for (const token of GENERIC_QUESTION_TOKENS) {
      expect(
        hasRealQuestions(
          asking([
            {
              question: token,
              options: null,
              recommendation: null,
              why: 'a claimed reason',
            },
          ]),
        ),
      ).toBe(false)
    }
    for (const disguised of ['(placeholder)!', '[TBD]', 'TODO?', '...question...']) {
      expect(
        hasRealQuestions(
          asking([
            {
              question: disguised,
              options: null,
              recommendation: null,
              why: 'a claimed reason',
            },
          ]),
        ),
      ).toBe(false)
    }
    expect(
      hasRealQuestions(
        asking([
          {
            question: '\u200B\u2060',
            options: null,
            recommendation: null,
            why: 'a claimed reason',
          },
        ]),
      ),
    ).toBe(false)
    const partial = asking([
      {
        question: 'which table?',
        options: null,
        recommendation: null,
        why: 'the schema changes',
      },
      { question: '   ', options: null, recommendation: null, why: 'unknown choice' },
    ])
    expect(hasRealQuestions(partial)).toBe(true)
    expect(realQuestions(partial).map((item) => item.question)).toEqual(['which table?'])
    expect(
      hasRealQuestions(
        parseWorkerReply(
          JSON.stringify(
            workerReply({
              status: 'done',
              questions: [
                {
                  question: 'Which table?',
                  options: null,
                  recommendation: null,
                  why: 'the schema changes',
                },
              ],
            }),
          ),
        ),
      ),
    ).toBe(true)
  })

  test('accepts every nullable field emitted by the worker reply contract', () => {
    const questions = realQuestions({
      status: 'asking',
      questions: [
        {
          question: 'Legacy?',
          why: 'Changes it.',
          options: ['a', 'b'],
          recommendation: null,
          criteria: null,
          levels: null,
        },
        {
          kind: 'choice',
          question: 'Typed choice?',
          why: 'Changes it.',
          options: [
            { name: 'a', criteria: null },
            { name: 'b', criteria: null },
          ],
          recommendation: null,
          criteria: null,
          levels: null,
        },
        {
          kind: 'yesno',
          question: 'Proceed?',
          why: 'Changes it.',
          options: null,
          recommendation: null,
          criteria: { yes: null, no: null },
          levels: null,
        },
        {
          kind: 'score',
          question: 'How much?',
          why: 'Changes it.',
          options: null,
          recommendation: null,
          criteria: null,
          levels: ['low', 'high'],
        },
      ],
    })
    expect(questions.map(({ kind }) => kind)).toEqual(['choice', 'choice', 'yesno', 'score'])
  })
})

describe('a worker asking is not a worker blocked', () => {
  test('the old word is accepted and normalized', () => {
    const r = parseWorkerReply(
      JSON.stringify(
        workerReply({
          status: 'blocked',
          summary: 'x',
          questions: [
            {
              question: 'q?',
              options: null,
              recommendation: null,
              why: null,
            },
          ],
        }),
      ),
    )
    expect(r?.status).toBe('asking')
  })
  test('the two vocabularies do not overlap', () => {
    const asking = parseWorkerReply(JSON.stringify(workerReply({ status: 'asking', summary: 'x' })))
    expect(asking?.status).toBe('asking')
    expect(detectBlockers('Docker access was denied, so I could not run the suite.')).not.toEqual(
      [],
    )
  })
})

describe('a worker that narrates in its own reply shape', () => {
  test('the LAST object wins, not the first and not the span', () => {
    const r = parseWorkerReply(
      [
        workerReply({ summary: 'Starting by reading the canon', files_changed: [] }),
        workerReply({ summary: 'Added the section', files_changed: ['a.ts', 'b.ts'] }),
      ]
        .map((value) => JSON.stringify(value))
        .join('\n'),
    )
    expect(r?.summary).toBe('Added the section')
    expect(r?.files_changed).toEqual(['a.ts', 'b.ts'])
  })
  test('a brace inside a string is not a brace', () => {
    expect(
      parseWorkerReply(JSON.stringify(workerReply({ summary: 'uses {curly} braces' })))?.summary,
    ).toBe('uses {curly} braces')
  })
  test('a later object that does not validate does not shadow a good one', () => {
    const r = parseWorkerReply(
      `${JSON.stringify(workerReply({ summary: 'real' }))}\n{"note":"trailing object with no status"}`,
    )
    expect(r?.summary).toBe('real')
  })
  test('multiple valid contract objects report their count and take the last', () => {
    const parsed = parseWorkerReplyWithCount<WorkerReply>(
      [
        workerReply({ summary: 'real reply' }),
        workerReply({ summary: 'quoted contract-shaped object' }),
      ]
        .map((value) => JSON.stringify(value))
        .join('\n'),
      WORKER_SCHEMA,
      valueMatchesReplySchema,
    )
    expect(parsed.reply?.summary).toBe('quoted contract-shaped object')
    expect(parsed.contractObjects).toBe(2)
  })
})
