// concern: workflows
/**
 * Exports and removes task documents through the installed task verbs, and tells which exported
 * documents are step copies. Must not decide what happens to a document.
 */
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { startBounded } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { RECORD_ID_PATTERN_SOURCE } from '../../../shared/record-id.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import { bottegaEntryArgv } from '../../../shared/self-spawn.ts'

const STEP_COPY_PREFIX = 'attached-text:'
const STEP_COPY_TITLE = new RegExp(
  `^${STEP_COPY_PREFIX}(${RECORD_ID_PATTERN_SOURCE})\\s+(\\S+)$`,
  'i',
)

const exportedDocumentSchema = z.object({
  id: z.string(),
  project: z.string(),
  task_key: z.string(),
  number: z.number().int().nullable(),
  role: z.string().nullable(),
  title: z.string(),
  body: z.string(),
})

export type StepCopyDocument = {
  id: string
  project: string
  label: string | null
  textId: string
  stepSlug: string
  body: string
  bodySha256: string
}

export type StepCopyDocumentPorts = {
  /** Writes every live task document into an empty or new directory. */
  export(directory: string): Promise<void>
  remove(document: StepCopyDocument): Promise<void>
}

/** One exported document: a step copy, or why it is not one. */
export type ExportedDocument = { id: string; label: string | null } & (
  | { copy: StepCopyDocument }
  /** claimsStepCopy: it has no role and its title starts like a step copy's. */
  | { copy: null; notStepCopy: string; claimsStepCopy: boolean }
)

function exportedDocument(value: unknown): ExportedDocument {
  const document = exportedDocumentSchema.parse(value)
  const { id, role } = document
  const label =
    document.number === null ? null : `${document.task_key.toUpperCase()}/${document.number}`
  const title = document.title.trim()
  const named = role === null ? STEP_COPY_TITLE.exec(title) : null
  if (!named)
    return {
      id,
      label,
      copy: null,
      notStepCopy:
        role === null
          ? 'the document is not a step copy: its title is not `attached-text:<workflow text id> <step slug>`'
          : `the document is not a step copy: it has the role ${role}`,
      claimsStepCopy: role === null && title.toLowerCase().startsWith(STEP_COPY_PREFIX),
    }
  return {
    id,
    label,
    copy: {
      id,
      project: document.project,
      label,
      textId: named[1]!.toLowerCase(),
      stepSlug: named[2]!,
      body: document.body,
      bodySha256: createHash('sha256').update(document.body, 'utf8').digest('hex'),
    },
  }
}

export function readExport(directory: string): ExportedDocument[] {
  return readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => exportedDocument(JSON.parse(readFileSync(join(directory, name), 'utf8'))))
}

function assertSucceeded(verb: string, child: { exitCode: number | null; stderr: string }): void {
  if (child.exitCode === 0) return
  throw new Error(
    renderRefusal(
      refusal(
        'workflow.text-restore-task-verb',
        `${PLATFORM_SLUG} ${verb} failed with exit ${child.exitCode}: ${child.stderr.trim()}`,
        { kind: 'edit', text: 'clear what it names, then run the text restore again' },
      ),
    ),
  )
}

export const taskVerbDocumentPorts: StepCopyDocumentPorts = {
  async export(directory) {
    const child = await startBounded(
      [...bottegaEntryArgv(PLATFORM_SLUG), 'task', 'doc', 'export', directory],
      { budget: 'self-cli', env: { ...process.env } },
    )
    assertSucceeded('task doc export', child)
  },
  async remove(document) {
    const project = document.project ? ['--project', document.project] : []
    const child = await startBounded(
      [
        ...bottegaEntryArgv(PLATFORM_SLUG),
        'task',
        'doc',
        'rm',
        document.label ?? document.id,
        ...project,
      ],
      { budget: 'self-cli', env: { ...process.env } },
    )
    assertSucceeded('task doc rm', child)
  },
}
