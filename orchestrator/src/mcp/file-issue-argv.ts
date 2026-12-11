// concern: mcp
/** Builds the argv file_issue shells to file its task. Knows the entry form; must not spawn or decide. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'

/** The argv that files the task; an agent that judged the task distinct passes the duplicate refusal through the entry. */
export function fileIssueTaskNewArgv(title: string, body: string): string[] {
  return [
    '--override',
    'task.possible-duplicate',
    '--reason',
    'orchestrator file_issue',
    'task',
    'new',
    '--project',
    PLATFORM_SLUG,
    '--title',
    title,
    '--body',
    body,
  ]
}
