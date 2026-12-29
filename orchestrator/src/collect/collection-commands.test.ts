import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { addRun, dir } from '../../test/fixtures/store.ts'
import { trackedTestResidue } from '../../test/residue.ts'
import { db, withReadOnlyDatabaseAccess } from '../database/db.ts'
import { FINDING_DUPLICATE_QUESTION } from '../typed-question/finding-duplicate-question.ts'
import { recordTypedQuestionAnswer } from '../typed-question/typed-question-answer-store.ts'
import { resultCommand } from './collection-commands.ts'
import { findingDuplicateSuggestions } from './finding-duplicate-suggestions.ts'

const trackResidue = trackedTestResidue()

test('result renders a lifecycle row without a dispatch-job lookup or thin-output warning', async () => {
  const id = addRun({ agent: '(architect)', job: 'hook-tree', status: 'ok', latency: 360_000 })
  const output = trackResidue(join(dir, `hook-tree-result-${id}.txt`))
  writeFileSync(output, 'hook lifecycle complete')
  db().query('UPDATE run SET output_path=? WHERE record_id=?').run(output, id)
  const lines: string[] = []

  await resultCommand(db(), ['result', String(id)], () => '', {
    log: (...values) => lines.push(values.join(' ')),
    error: (...values) => lines.push(values.join(' ')),
    exit: (code) => {
      throw new Error(`unexpected exit ${code}`)
    },
  })

  expect(lines.join('\n')).toContain('hook lifecycle complete')
  expect(lines.join('\n')).not.toContain('thin:')
})

test.each(['vendor-probe', 'not-a-job'])(
  'result renders recorded undeclared job %s',
  async (job) => {
    const id = addRun({ agent: 'codex', job, status: 'ok', latency: 360_000 })
    const output = trackResidue(join(dir, `${job}-result-${id}.txt`))
    writeFileSync(output, `${job} complete`)
    db().query('UPDATE run SET output_path=? WHERE record_id=?').run(output, id)
    const lines: string[] = []

    await resultCommand(db(), ['result', String(id)], () => '', {
      log: (...values) => lines.push(values.join(' ')),
      error: (...values) => lines.push(values.join(' ')),
      exit: (code) => {
        throw new Error(`unexpected exit ${code}`)
      },
    })

    expect(lines.join('\n')).toContain(`${job} complete`)
    expect(lines.join('\n')).not.toContain('thin:')
  },
)

test('result tells the caller how to open a released writing tree', async () => {
  const id = addRun({ agent: 'codex', job: 'implement' })
  db()
    .query('UPDATE run SET minted_branch=?, worktree=NULL WHERE record_id=?')
    .run('DEV-1084-work', id)
  const lines: string[] = []

  await resultCommand(db(), ['result', String(id)], () => '', {
    log: (...values) => lines.push(values.join(' ')),
    error: (...values) => lines.push(values.join(' ')),
    exit: (code) => {
      throw new Error(`unexpected exit ${code}`)
    },
  })

  expect(lines.join('\n')).toContain(
    `branch:    DEV-1084-work\n  open tree:  ${PLATFORM_SLUG} tree open ${id}`,
  )
})

test('result tells a retired recorded writing job how to open its released tree', async () => {
  const id = addRun({ agent: 'codex', job: 'retired-writer' })
  db()
    .query('UPDATE run SET minted_branch=?, worktree=NULL WHERE record_id=?')
    .run('DEV-1400-retired', id)
  const lines: string[] = []

  await resultCommand(db(), ['result', String(id)], () => '', {
    log: (...values) => lines.push(values.join(' ')),
    error: (...values) => lines.push(values.join(' ')),
    exit: (code) => {
      throw new Error(`unexpected exit ${code}`)
    },
  })

  expect(lines.join('\n')).toContain(
    `branch:    DEV-1400-retired\n  open tree:  ${PLATFORM_SLUG} tree open ${id}`,
  )
})

test('result explains why a released writing branch remains and how to prune it', async () => {
  const id = addRun({ agent: 'codex', job: 'implement', repo: 'fixture-project' })
  db()
    .query(
      'UPDATE run SET minted_branch=?,branch_kept=?,launch_key=?,worktree=NULL WHERE record_id=?',
    )
    .run('DEV-1199-orch-1', 'DEV-1199-orch-1', 'DEV-1199', id)
  const lines: string[] = []

  await resultCommand(db(), ['result', String(id)], () => '', {
    log: (...values) => lines.push(values.join(' ')),
    error: (...values) => lines.push(values.join(' ')),
    exit: (code) => {
      throw new Error(`unexpected exit ${code}`)
    },
  })

  expect(lines.join('\n')).toContain(
    "retained:  DEV-1199-orch-1 is kept so this run's commits stay recoverable until the task lands",
  )
  expect(lines.join('\n')).toContain(
    `prune:     ${PLATFORM_SLUG} tree branch prune --project fixture-project --key DEV-1199`,
  )
})

/** Two review runs of one review with one finding each, so collecting either asks about one pair. */
function seedFindingPair(): string {
  const reviewId = newRecordId()
  db()
    .query('INSERT INTO review (record_id,number,recorded_at) VALUES (?,1,?)')
    .run(reviewId, new Date().toISOString())
  const runIds = [1, 2].map((ordinal) => {
    const runId = addRun({ agent: 'codex', job: 'review-lens' })
    const lensId = newRecordId()
    db()
      .query(
        `INSERT INTO review_lens
         (record_id,review_record_id,run_record_id,lens,agent,standards_read,files_covered,
          commands_run,could_not_verify)
         VALUES (?,?,?,'correctness','codex','[]','[]','[]','[]')`,
      )
      .run(lensId, reviewId, runId)
    db()
      .query(
        `INSERT INTO review_finding
         (record_id,review_record_id,review_lens_record_id,ordinal,severity,location,evidence,
          proposed_correction)
         VALUES (?,?,?,?,'high','file.ts:1','evidence','fix')`,
      )
      .run(newRecordId(), reviewId, lensId, ordinal)
    return runId
  })
  return runIds[0]!
}

const answeringAsk = async () => ({
  kind: 'answer' as const,
  answer: { noul: 0.95 },
  model: 'jev',
  inputTokens: 1,
  latencyMs: 1,
})

const answerCount = () =>
  db()
    .query('SELECT COUNT(*) AS count FROM typed_question_answer WHERE question_id=?')
    .get(FINDING_DUPLICATE_QUESTION.id)

test('a read-only result records the duplicate answer and suggests the pair', async () => {
  const id = seedFindingPair()
  const lines: string[] = []

  await withReadOnlyDatabaseAccess(() =>
    resultCommand(
      db(),
      ['result', String(id)],
      () => '',
      {
        log: (...values) => lines.push(values.join(' ')),
        error: (...values) => lines.push(values.join(' ')),
        exit: (code) => {
          throw new Error(`unexpected exit ${code}`)
        },
      },
      answeringAsk,
    ),
  )

  expect(answerCount()).toEqual({ count: 1 })
  expect(lines.join('\n')).toContain('likely duplicate 0.95')
})

test('a read-only command that records through the ordinary writer is refused, not ignored', async () => {
  const id = seedFindingPair()

  await expect(
    withReadOnlyDatabaseAccess(() =>
      findingDuplicateSuggestions(db(), id, {
        ask: answeringAsk,
        record: recordTypedQuestionAnswer,
      }),
    ),
  ).rejects.toThrow('database.write-from-read-only-command')
})
