// concern: cli
/** Registers ruling mutation adapters and validates file-backed text. */

import { readFileSync } from 'node:fs'
import type { Command } from 'commander'
import { requestedSpace } from '../../../shared/command-space.ts'
import { FILING_DOC_SCOPES, type FilingDocScope } from '../../../shared/docs.ts'
import {
  ANSWER_CHANNEL_CLI,
  ANSWER_CHANNEL_VALUES,
  type AnswerChannel,
} from '../../../shared/question-vocabulary.ts'
import { projectAt, projectByName } from '../project/projects.ts'
import { checkCommandProjectSpace, explicitCommandSpace } from '../record/record-command-space.ts'
import { checkQuestionCommandSpace } from '../run/question-command-space.ts'
import type { RulingFileStores } from '../run/ruling-file.ts'
import { log, parseChangedAfter } from './support.ts'

function requiredText(value: string, label: string): string {
  if (!value.trim()) throw new Error(`${label} must not be empty`)
  return value
}

function rulingFileAs(value: string): 'doc' | 'canon' {
  if (value !== 'doc' && value !== 'canon') throw new Error('--as must be doc or canon')
  return value
}

function filingScope(value: string | undefined): FilingDocScope | undefined {
  if (value === undefined) return undefined
  if (!(FILING_DOC_SCOPES as readonly string[]).includes(value)) {
    throw new Error(`--scope must be one of: ${FILING_DOC_SCOPES.join(', ')}`)
  }
  return value as FilingDocScope
}

function filingChannel(value: string | undefined): AnswerChannel {
  const channel = value ?? ANSWER_CHANNEL_CLI
  if (!ANSWER_CHANNEL_VALUES.includes(channel as AnswerChannel)) {
    throw new Error(`--channel must be one of: ${ANSWER_CHANNEL_VALUES.join(', ')}`)
  }
  return channel as AnswerChannel
}

async function rulingFileStores(): Promise<RulingFileStores> {
  const [docs, revisions, notes, documentSpace] = await Promise.all([
    import('../doc/docs.ts'),
    import('../doc/doc-revision-store.ts'),
    import('../mcp/hub-notes.ts'),
    import('../doc/doc-write-allowed.ts'),
  ])
  return {
    writeDoc: async (input) => {
      const project = documentSpace.docWriteProjectName(input.scope, input.subject ?? null)
      const selected = await explicitCommandSpace(
        project
          ? () => {
              const row = projectByName(project)
              if (!row) throw new Error(`unknown project ${project}`)
              return row
            }
          : null,
      )
      const doc = await docs.setDoc(input, selected)
      const revision = doc.revision ? revisions.getStoredDocRevision(doc.revision) : null
      if (!revision) throw new Error('filed ruling document has no revision')
      return { id: doc.record_id, revision: revision.record_id, revisionNumber: revision.number }
    },
    fileNote: async (value, options) => {
      if (requestedSpace() !== undefined)
        await checkCommandProjectSpace(projectAt(options?.cwd ?? process.cwd()))
      return notes.fileNote(value, options)
    },
  }
}

function registerQuestionIdentities(program: Command): void {
  program
    .command('question-identities')
    .description('print numeric question identities and their durable record ids as JSON')
    .argument('<identifiers...>', 'question numbers or UUIDs')
    .allowExcessArguments(false)
    .action(async (identifiers: string[]) => {
      const [database, identity] = await Promise.all([
        import('../database/db.ts'),
        import('../run/question-identifier.ts'),
      ])
      log(JSON.stringify(await identity.questionIdentityMap(database.db(), identifiers)))
    })
}

async function printRulings(options: {
  since?: string
  changedAfter?: string
  kind: string
  json?: boolean
}): Promise<void> {
  if (!['workflow', 'run', 'all'].includes(options.kind))
    throw new Error('--kind must be workflow, run, or all')
  const kind = options.kind as 'workflow' | 'run' | 'all'
  const changedAfter = parseChangedAfter({
    value: options.changedAfter,
    since: options.since,
    json: options.json,
  })
  const { listRulingChanges, listRulings } = await import('../run/ruling-list.ts')
  const spaceId = (await explicitCommandSpace())?.spaceId
  if (changedAfter === null) {
    log(JSON.stringify(await listRulings({ since: options.since, kind, spaceId })))
    return
  }
  log(
    JSON.stringify(await listRulingChanges({ since: options.since, changedAfter, kind, spaceId })),
  )
}

function registerOverturn(ruling: Command): void {
  ruling
    .command('overturn <question-id>')
    .description('overturn a recorded ruling')
    .requiredOption('--because <reason>', 'record why the ruling is overturned')
    .option('--replacement <ruling>', 'record this replacement ruling')
    .option('--replacement-file <path>', 'read the replacement ruling from this file')
    .option('--from-operator', 'attribute the overturn to the operator')
    .allowExcessArguments(false)
    .action(async (questionId, options) => {
      const [database, identity, overturn, text] = await Promise.all([
        import('../database/db.ts'),
        import('../run/question-identifier.ts'),
        import('../run/ruling-overturn.ts'),
        import('../run/ruling-file-text.ts'),
      ])
      if (options.replacement !== undefined && options.replacementFile !== undefined) {
        throw new Error(
          'pass a replacement with either --replacement or --replacement-file, not both',
        )
      }
      const replacement =
        options.replacementFile === undefined
          ? (options.replacement ?? null)
          : readFileSync(options.replacementFile, 'utf8')
      const resolvedQuestion = await identity.resolveQuestionIdentifier(database.db(), questionId)
      await checkQuestionCommandSpace([resolvedQuestion])
      const result = await overturn.overturnRuling({
        questionId: resolvedQuestion,
        reason: requiredText(options.because, '--because'),
        replacement: replacement === null ? null : requiredText(replacement, 'replacement'),
        fromOperator: Boolean(options.fromOperator),
      })
      for (const line of text.rulingFileOfferLines({
        questionIds: [result.question_id],
        operatorAttributed: text.operatorAttributedRuling({
          fromOperator: Boolean(options.fromOperator),
        }),
        json: false,
      })) {
        log(line)
      }
    })
}

function registerFiling(ruling: Command): void {
  ruling
    .command('file <question-id>')
    .description('file a recorded ruling as a document or canon proposal')
    .requiredOption('--as <kind>', 'file the ruling as doc or canon')
    .option('--scope <doc-scope>', 'file the document in this scope')
    .option('--subject <subject>', 'file the document under this subject')
    .option('--title <title>', 'use this document title')
    .option('--from-operator', 'attribute the filing to the operator')
    .option('--channel <channel>', 'record the channel that requested the filing')
    .option('--json', 'write the filing result as JSON')
    .allowExcessArguments(false)
    .action(async (questionId, options) => {
      const [database, identity, rulingModule] = await Promise.all([
        import('../database/db.ts'),
        import('../run/question-identifier.ts'),
        import('../run/ruling-file.ts'),
      ])
      const resolvedQuestion = await identity.resolveQuestionIdentifier(database.db(), questionId)
      await checkQuestionCommandSpace([resolvedQuestion])
      const result = await rulingModule.fileRuling(
        {
          questionId: resolvedQuestion,
          as: rulingFileAs(options.as),
          scope: filingScope(options.scope),
          subject: options.subject,
          title: options.title,
          fromOperator: Boolean(options.fromOperator),
          channel: filingChannel(options.channel),
        },
        await rulingFileStores(),
      )
      if (options.json) log(JSON.stringify(result))
      else {
        const shown = result.filed_label ?? result.filed_ref
        const identity = result.filed_record_id ? ` (${result.filed_record_id})` : ''
        log(`filed as ${result.filed_as} at ${shown}${identity}`)
      }
    })
}

export function register(program: Command): void {
  registerQuestionIdentities(program)
  const question = program.command('question').description('manage worker questions')
  question
    .command('close <id>')
    .description('close a question without recording a ruling')
    .requiredOption('--reason <text>', 'record why the question is closed')
    .allowExcessArguments(false)
    .action(async (id, options) => {
      const [database, identity, { closeQuestionByOperator }] = await Promise.all([
        import('../database/db.ts'),
        import('../run/question-identifier.ts'),
        import('../run/question-close.ts'),
      ])
      const questionId = await identity.resolveQuestionIdentifier(database.db(), id)
      await checkQuestionCommandSpace([questionId])
      await closeQuestionByOperator(questionId, requiredText(options.reason, '--reason'))
      log(`closed question ${questionId}`)
    })
  const ruling = program.command('ruling').description('inspect and preserve recorded rulings')
  ruling
    .command('list')
    .description('list recorded run and workflow rulings')
    .option('--since <ISO>', 'include ruling activity since this instant')
    .option('--changed-after <sequence>', 'include source rows changed after this cursor')
    .option('--kind <kind>', 'workflow, run, or all', 'all')
    .option('--json', 'write the rulings as JSON')
    .allowExcessArguments(false)
    .action(printRulings)
  registerOverturn(ruling)
  registerFiling(ruling)
}
