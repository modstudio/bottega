// concern: operator-waiting
/** Thin CLI adapters for relaying and listing people's rulings. */

import { requestedSpace } from '../../../shared/command-space.ts'
import type {
  ClaimedOperatorNotification,
  OperatorWaitingItem,
} from '../../../shared/orch-contract.ts'
import { bareQuestionSelector } from '../cli/args.ts'
import { checkCommandNamedSpace, explicitCommandSpace } from '../record/record-command-space.ts'
import { claimOperatorNotifications, operatorWaiting, relayQuestion } from './operator-waiting.ts'

type Presentation = { log(value: string): void }
const hasNotification = (
  row: OperatorWaitingItem | ClaimedOperatorNotification,
): row is ClaimedOperatorNotification => 'notification' in row

export async function relayCommand(
  runId: string,
  args: string[],
  note: string | undefined,
  presentation: Presentation,
  resolveQuestion: (identifier: string) => string | Promise<string>,
): Promise<void> {
  if (!note?.trim()) throw new Error('--note is required')
  const accepted = new Set([`--note=${note}`, '--note', note])
  const selectors = args.filter((arg) => !accepted.has(arg))
  const questions = selectors.map((arg) => {
    const question = bareQuestionSelector(arg)
    if (question === null) throw new Error(`unrecognized relay argument ${arg}`)
    return question
  })
  if (questions.length > 1) throw new Error('pass at most one --q<id>')
  const question = questions[0] === undefined ? undefined : await resolveQuestion(questions[0])
  const { id } = await relayQuestion(
    runId,
    question,
    note.trim(),
    undefined,
    undefined,
    async (spaceId) => {
      if (requestedSpace() === undefined) return
      if (!spaceId) throw new Error('could not establish the question space; retry without --space')
      await checkCommandNamedSpace(spaceId)
    },
  )
  presentation.log(`question ${id} is waiting on the operator`)
}

export async function waitingCommand(
  options: { json: boolean; claimNotifications: boolean },
  presentation: Presentation,
): Promise<void> {
  const space = await explicitCommandSpace()
  const rows = options.claimNotifications
    ? await claimOperatorNotifications(undefined, undefined, space?.spaceId)
    : await operatorWaiting(undefined, space?.spaceId)
  if (options.json) {
    presentation.log(JSON.stringify(rows))
    return
  }
  presentation.log(
    rows
      .map(
        (row) =>
          `${row.kind} ${row.id}  ${row.project}${row.task_key ? ` ${row.task_key}` : ''}  since ${row.waiting_since}\n` +
          `${row.question}\nanswer: ${row.answer_command}` +
          (hasNotification(row)
            ? `\nnotification: ${row.notification.title}\n${row.notification.body}\n${row.notification.link}`
            : ''),
      )
      .join('\n\n'),
  )
}
