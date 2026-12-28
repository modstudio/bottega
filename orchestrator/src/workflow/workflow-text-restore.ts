// concern: workflows
/**
 * Owns the restore of workflow step texts from their document copies: the preview list, the
 * apply over that list, and the rule that a document is removed only after its text reads back.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { resolveStateRoot } from '../../../shared/state-directory.ts'
import {
  decideStepCopy,
  type StepCopyDecision,
  type StepCopyStage,
} from './workflow-text-restore-decision.ts'
import {
  readStepCopies,
  type StepCopyDocument,
  type StepCopyDocumentPorts,
} from './workflow-text-restore-documents.ts'
import type { StepTextRecordPorts } from './workflow-text-restore-record.ts'

export type StepTextRestorePorts = {
  documents: StepCopyDocumentPorts
  record: StepTextRecordPorts
}

const listSchema = z.object({
  entries: z.array(
    z.object({
      documentId: z.string(),
      document: z.string(),
      textId: z.string(),
      bodySha256: z.string(),
      action: z.enum(['restore', 'remove', 'keep']),
      reason: z.string().optional(),
    }),
  ),
})

type ListEntry = z.infer<typeof listSchema>['entries'][number]

const OUTCOMES = ['restore', 'remove', 'restored', 'removed', 'already removed', 'keep', 'kept']

type Outcome = { outcome: string; document: string; reason?: string }

function report(outcomes: readonly Outcome[]): string[] {
  const counts = OUTCOMES.flatMap((name) => {
    const count = outcomes.filter(({ outcome }) => outcome === name).length
    return count ? [`${name}: ${count}`] : []
  })
  const reasons = outcomes.flatMap(({ outcome, document, reason }) =>
    reason ? [`${outcome} ${document}: ${reason}`] : [],
  )
  return [...(counts.length ? counts : ['no step-copy document']), ...reasons]
}

type Judged = { decision: StepCopyDecision; project: string; stageRecordId: string; at: string }

/** Reads what one document's decision needs, the stage only when the original is gone. */
async function judge(document: StepCopyDocument, record: StepTextRecordPorts): Promise<Judged> {
  const link = await record.link(document.textId)
  const heldBody = link ? await record.heldBody(document.textId) : null
  let project = ''
  let stage: StepCopyStage | null = null
  if (link && heldBody === null) {
    const read = await record.stage(link.stageRecordId)
    project = read.project
    stage = read.stage
  }
  return {
    decision: decideStepCopy({
      documentId: document.id,
      documentLabel: document.label,
      stepSlug: document.stepSlug,
      body: document.body,
      link,
      heldBody,
      stage,
    }),
    project,
    stageRecordId: link?.stageRecordId ?? '',
    at: link?.copiedAt ?? '',
  }
}

const named = (document: StepCopyDocument): string => document.label ?? document.id

async function previewEntry(
  document: StepCopyDocument,
  record: StepTextRecordPorts,
): Promise<ListEntry> {
  const entry = {
    documentId: document.id,
    document: named(document),
    textId: document.textId,
    bodySha256: document.bodySha256,
  }
  try {
    const { decision } = await judge(document, record)
    return decision.action === 'keep'
      ? { ...entry, action: 'keep', reason: decision.reason }
      : { ...entry, action: decision.action }
  } catch (error) {
    if (record.unreachable(error)) throw error
    return { ...entry, action: 'keep', reason: (error as Error).message }
  }
}

const stamp = (): string => `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`

function stepTextRestoreDirectory(env = process.env): string {
  return join(resolveStateRoot(env), 'workflow-text-restore', stamp())
}

export async function previewStepTextRestore(
  ports: StepTextRestorePorts,
  directory: string = stepTextRestoreDirectory(),
): Promise<string> {
  const exported = join(directory, 'documents')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  await ports.documents.export(exported)
  const entries: ListEntry[] = []
  for (const document of readStepCopies(exported))
    entries.push(await previewEntry(document, ports.record))
  const list = join(directory, 'list.json')
  writeFileSync(list, `${JSON.stringify({ entries }, null, 2)}\n`, { flag: 'wx' })
  return [
    `list: ${list}`,
    ...report(entries.map((entry) => ({ ...entry, outcome: entry.action }))),
    `apply it with: ${PLATFORM_SLUG} workflow text restore --apply ${list}`,
  ].join('\n')
}

async function restore(
  document: StepCopyDocument,
  judged: Judged & { decision: { action: 'restore'; stepOrdinal: number } },
  record: StepTextRecordPorts,
): Promise<string | null> {
  try {
    await record.write({
      textId: document.textId,
      project: judged.project,
      stageRecordId: judged.stageRecordId,
      stepOrdinal: judged.decision.stepOrdinal,
      stepSlug: document.stepSlug,
      body: document.body,
      createdAt: judged.at,
    })
  } catch (error) {
    if (record.unreachable(error)) throw error
    return `the record refused the restore: ${(error as Error).message}`
  }
  return (await record.heldBody(document.textId)) === document.body
    ? null
    : 'the restored text does not read back equal to the document'
}

async function applyDocument(
  document: StepCopyDocument,
  ports: StepTextRestorePorts,
): Promise<Outcome> {
  const kept = (reason: string): Outcome => ({ outcome: 'kept', document: named(document), reason })
  const judged = await judge(document, ports.record)
  const { decision } = judged
  if (decision.action === 'keep') return kept(decision.reason)
  if (decision.action === 'restore') {
    const failure = await restore(document, { ...judged, decision }, ports.record)
    if (failure) return kept(failure)
  }
  await ports.documents.remove(document)
  return {
    outcome: decision.action === 'restore' ? 'restored' : 'removed',
    document: named(document),
  }
}

async function applyEntry(
  entry: ListEntry,
  document: StepCopyDocument | undefined,
  ports: StepTextRestorePorts,
): Promise<Outcome> {
  const kept = (reason: string): Outcome => ({ outcome: 'kept', document: entry.document, reason })
  if (!document) return { outcome: 'already removed', document: entry.document }
  if (entry.action === 'keep') return kept(entry.reason ?? 'kept by the preview')
  if (document.bodySha256 !== entry.bodySha256 || document.textId !== entry.textId)
    return kept('the document changed since the preview; run the preview again')
  try {
    return await applyDocument(document, ports)
  } catch (error) {
    if (ports.record.unreachable(error)) throw error
    return kept((error as Error).message)
  }
}

export async function applyStepTextRestore(
  listPath: string,
  ports: StepTextRestorePorts,
): Promise<string> {
  const list = resolve(listPath)
  const { entries } = listSchema.parse(JSON.parse(readFileSync(list, 'utf8')))
  const exported = join(dirname(list), `apply-${stamp()}`)
  await ports.documents.export(exported)
  const documents = new Map(readStepCopies(exported).map((document) => [document.id, document]))
  const outcomes: Outcome[] = []
  for (const entry of entries) {
    try {
      outcomes.push(await applyEntry(entry, documents.get(entry.documentId), ports))
    } catch (error) {
      throw new Error(
        [
          `the restore stopped at ${entry.document} with ${entries.length - outcomes.length} of ${entries.length} entries not done: ${(error as Error).message}`,
          ...report(outcomes),
          `when the record is reachable, rerun: ${PLATFORM_SLUG} workflow text restore --apply ${list}`,
        ].join('\n'),
      )
    }
  }
  return report(outcomes).join('\n')
}
