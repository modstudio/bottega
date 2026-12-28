// concern: issue-handoff
/** Reads and writes the filed-issue coordinator's handoff, the task's one working-state item. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { HANDOFF_ITEM_ID } from '../../../shared/context-item-vocabulary.ts'
import { getContext, setContextItem } from '../doc/context-service.ts'
import { CONTEXT_ITEM_MAX_CHARS } from '../doc/doc-context-write.ts'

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
