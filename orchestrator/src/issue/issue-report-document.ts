/**
 * Where a filed issue's report lives: a task with a short conforming description, and the full
 * report in an attached document the description marks. Readers take the document for a marked
 * task and the description for an issue filed before the mark.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { concernStateDirectory } from '../../../shared/state-directory.ts'
import {
  conformingTaskDescription,
  conformingTaskTitle,
  TASK_TITLE_MAX,
} from '../../../shared/task-shape.ts'
import { taskReader } from '../workflow/task-read-port.ts'

export const FILED_ISSUE_REPORT_TITLE = 'Filed issue report'
const MARKER = 'The full report is the attached task document'
const MARKER_LINE = `${MARKER} "${FILED_ISSUE_REPORT_TITLE}".`

export function filedReportTaskTitle(kind: 'defect' | 'suggestion', summary: string) {
  const prefixed = `[${kind.toUpperCase()}] ${summary.replace(/\s+/g, ' ').trim()}`
  return {
    title: conformingTaskTitle(prefixed),
    shortened: prefixed.length > TASK_TITLE_MAX,
  }
}

export function filedReportTaskDescription(input: {
  kind: 'defect' | 'suggestion'
  what_happened: string
  expected: string
}): string {
  return conformingTaskDescription({
    objective: input.what_happened,
    criteria: input.expected,
    context: { lead: `Filed ${input.kind}. ${MARKER_LINE}` },
  })
}

export function hasFiledReportDocument(body: string | null | undefined): boolean {
  return body?.includes(`${MARKER} "${FILED_ISSUE_REPORT_TITLE}".`) ?? false
}

function filedReportAttachCommand(key: string, project: string, path: string): string[] {
  return [
    'task',
    'doc',
    'new',
    key,
    '--project',
    project,
    '--title',
    FILED_ISSUE_REPORT_TITLE,
    '--body-file',
    path,
  ]
}

export type FiledReportReader = {
  documents(key: string, scope: { project: string }): Promise<{ label: string; title: string }[]>
  document(label: string, scope: { project: string }): Promise<{ body: string }>
}

/** The report text of a marked issue, or null when the task is unmarked or the document is absent. */
async function readFiledReport(
  task: { key: string; body?: string | null },
  project: string,
  reader: FiledReportReader,
): Promise<string | null> {
  if (!hasFiledReportDocument(task.body)) return null
  const found = (await reader.documents(task.key, { project })).find(
    (document) => document.title === FILED_ISSUE_REPORT_TITLE,
  )
  return found ? (await reader.document(found.label, { project })).body : null
}

/**
 * The second step of filing. The report is on disk before the write, so a failed attach loses
 * nothing: the refusal names the file and the command that attaches it, and the marked task is not
 * dispatched until the document exists.
 */
export async function attachFiledReport(
  key: string,
  project: string,
  report: string,
  run: (args: string[]) => Promise<string>,
  directory = concernStateDirectory('orchestrator', process.env),
): Promise<void> {
  const folder = mkdtempSync(join(directory, 'filed-issue-report-'))
  const path = join(folder, 'report.md')
  writeFileSync(path, report)
  const args = filedReportAttachCommand(key, project, path)
  try {
    await run(args)
  } catch (error) {
    throw new Error(
      `${key} was filed, but its report was not attached: ${error instanceof Error ? error.message : String(error)}. ` +
        `The full report is kept at ${path}; ${key} is not dispatched until it is attached. ` +
        `Do not file it again; run: ${PLATFORM_SLUG} task doc new ${key} --project ${project} --title "${FILED_ISSUE_REPORT_TITLE}" --body-file ${path}`,
    )
  }
  rmSync(folder, { recursive: true, force: true })
}

const installedReportReader: FiledReportReader = {
  documents: (key, scope) => taskReader().documents(key, scope),
  document: (label, scope) => taskReader().document(label, scope),
}

/** `shown` with the report text its marked description points at. */
export async function withFiledReport<T extends { task: { key: string; body?: string | null } }>(
  shown: T,
  project: string,
  reader: FiledReportReader = installedReportReader,
): Promise<T & { report: string | null }> {
  return { ...shown, report: await readFiledReport(shown.task, project, reader) }
}

/** The linked fix task an issue files in another project's tracker. */
export function linkedFixTaskArgs(
  issue: { key: string; title: string },
  project: string,
  cause: string | null | undefined,
): string[] {
  return [
    'task',
    'tracker-new',
    '--project',
    project,
    '--title',
    conformingTaskTitle(`[${issue.key}] ${issue.title}`),
    '--body',
    conformingTaskDescription({
      objective: `Fix the defect filed as ${issue.key}: ${cause || issue.title}`,
      criteria: `The defect filed as ${issue.key} no longer reproduces.`,
      context: { lead: `Filed from ${issue.key}.` },
    }),
  ]
}
