// concern: issue-handoff
/** Reads and writes the filed-issue coordinator's handoff, the task's one working-state item. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { HANDOFF_ITEM_ID } from '../../../shared/context-item-vocabulary.ts'
import type { IssueWorkerReply } from '../contract/contract.ts'
import { getContext, setContextItem } from '../doc/context-service.ts'
import { CONTEXT_ITEM_MAX_CHARS } from '../doc/doc-context-write.ts'
import { issueResumeLine } from './issue-resume.ts'

type IssueResult = Pick<
  IssueWorkerReply,
  | 'outcome'
  | 'cause_location'
  | 'cause_matched_report'
  | 'established_cause'
  | 'reproduction'
  | 'before'
  | 'not_established'
> & { questions?: unknown[] | null }

/**
 * One coordinator outcome. What nothing else stores leads: the verdict, the resume line and the
 * open questions; an over-limit handoff is cut from the other end.
 */
export function issueOutcomeDocument(
  issue: { key: string },
  result: IssueResult,
  {
    fix,
    verdict = [],
    extra = [],
    resumeLine = issueResumeLine(issue.key),
  }: { fix?: IssueWorkerReply; verdict?: string[]; extra?: string[]; resumeLine?: string },
): string {
  return [
    `Outcome: ${result.outcome ?? 'handback'}`,
    ...verdict,
    resumeLine,
    ...(result.questions?.length ? [`Open questions: ${JSON.stringify(result.questions)}`] : []),
    `Cause location: ${result.cause_location ?? 'not established'}`,
    `Cause matched report: ${result.cause_matched_report == null ? 'not established' : result.cause_matched_report ? 'yes' : 'no'}`,
    `Established cause: ${result.established_cause ?? 'not established'}`,
    `Reproduction recipe: ${JSON.stringify(result.reproduction)}`,
    `Before: ${result.before ?? 'not measured'}`,
    ...(fix
      ? [
          `After: ${fix.after ?? 'not measured'}`,
          `Plain gate: ${fix.plain_gate ?? 'not run'}`,
          `Worker gate: ${fix.worker_gate ?? 'not run'}`,
          `Blast radius: ${fix.blast_radius}`,
          `Branch: ${fix.branch ?? 'none'}`,
        ]
      : []),
    ...extra,
    `What could not be established: ${result.not_established}`,
  ].join('\n\n')
}

/** The title and body as one item; an over-limit one is cut and ends with where to read the run. */
export function issueHandoffText(
  key: string,
  title: string,
  body: string,
  runId: string | null,
): string {
  const text = `${title}\n\n${body}`
  const limit = CONTEXT_ITEM_MAX_CHARS.handoff
  if (text.length <= limit) return text
  const record = runId ? `run show ${runId}` : `task show ${key}`
  const pointer = `\n\n[cut at ${limit} characters; record: ${PLATFORM_SLUG} ${record}]`
  // A cut may not leave half of a surrogate pair behind.
  return `${text.slice(0, limit - pointer.length).replace(/[\uD800-\uDBFF]$/, '')}${pointer}`
}

export async function writeIssueHandoff(
  key: string,
  title: string,
  body: string,
  runId: string | null,
  write: typeof setContextItem = setContextItem,
): Promise<void> {
  await write({
    task: key,
    id: HANDOFF_ITEM_ID,
    kind: 'handoff',
    source: runId ? `issue coordinator run ${runId}` : 'issue coordinator',
    body: issueHandoffText(key, title, body, runId),
  })
}

export async function storedIssueHandoff(
  key: string,
  read: typeof getContext = getContext,
): Promise<string | null> {
  return (await read({ task: key })).items.find((item) => item.kind === 'handoff')?.body ?? null
}
