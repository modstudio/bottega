import { PLATFORM_SLUG } from './brand.ts'
import { renderRefusal, uncodedRefusal } from './refusal.ts'

export function missingTaskLine(key: string): string {
  return `no task ${key}`
}

export function missingTaskRecordLine(recordId: string): string {
  return `no task record ${recordId}`
}

export type MissingTaskTrackerLeg = {
  source: string
  status: 'current' | 'failing' | 'stale' | 'unreadable'
  lastError: string | null
  consecutiveFailures?: number
  failingSince: string | null
}

/** Decide a missing-task refusal from register ownership and collector health only. */
export function missingTaskRefusal(
  key: string,
  owningProject: string | null | undefined,
  trackerLeg?: MissingTaskTrackerLeg,
): string {
  const condition = missingTaskLine(key)
  if (owningProject === null) {
    const prefix = key.toUpperCase().match(/^([A-Z][A-Z0-9]*)-\d+$/)?.[1]
    if (prefix) {
      return renderRefusal(
        uncodedRefusal(condition, {
          kind: 'edit',
          text:
            `no registered project owns key prefix ${prefix}; check the register with ` +
            `\`${PLATFORM_SLUG} project list\`, and add the prefix to its project with ` +
            `\`${PLATFORM_SLUG} project set <project> --settings\``,
        }),
      )
    }
  }
  if (owningProject && trackerLeg && trackerLeg.status !== 'current') {
    const details = [
      `collector leg ${trackerLeg.source} is ${trackerLeg.status}`,
      ...(trackerLeg.lastError ? [`last error: ${trackerLeg.lastError}`] : []),
      ...(trackerLeg.consecutiveFailures !== undefined
        ? [`consecutive failures: ${trackerLeg.consecutiveFailures}`]
        : []),
      ...(trackerLeg.failingSince ? [`failing since: ${trackerLeg.failingSince}`] : []),
    ]
    return renderRefusal(
      uncodedRefusal(`${condition}\n${details.join('\n')}`, {
        kind: 'edit',
        text: `clear the leg's error, confirm with \`${PLATFORM_SLUG} record collector-legs\`, and retry`,
      }),
    )
  }
  const tracker = owningProject ? ` in ${owningProject}'s tracker` : ''
  return renderRefusal(
    uncodedRefusal(condition, {
      kind: 'edit',
      text: `if it was just created or promoted${tracker}, run \`${PLATFORM_SLUG} record pull --only tasks\` and retry`,
    }),
  )
}

export function missingTaskMessage(key: string): string {
  return missingTaskRefusal(key, undefined)
}

export function namesMissingTask(text: string, key: string): boolean {
  const expected = missingTaskLine(key)
  return text.split('\n').some((line) => line.trim() === expected)
}

/** Match either task-read port's missing-record line without depending on record-id casing. */
export function namesMissingTaskRecord(text: string, recordId: string): boolean {
  const expected = missingTaskLine(recordId).toLowerCase()
  const localExpected = missingTaskRecordLine(recordId).toLowerCase()
  return text
    .split('\n')
    .some((line) => [expected, localExpected].includes(line.trim().toLowerCase()))
}
