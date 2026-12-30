import { hostedWriteDestination } from './hosted-write-destination.ts'
import { hostedNoteIdentity, type NoteClientOptions, type NoteWriteOptions } from './note-client.ts'
import { projects, type RegisteredProject } from './projects.ts'
import { hostedTaskIdentity } from './task-client.ts'
import { partitionProjectRows, taskProjectDestination } from './task-project-space.ts'

/** Selects note destinations and local mirror behavior for each operation. */
export function noteSpaceSelection(options: NoteClientOptions = {}) {
  const selected = options.namedSpace ? options.recordSpace : undefined
  return {
    async readSpaces(project?: string): Promise<string[]> {
      if (selected) return [selected]
      const identity = await hostedNoteIdentity(options)
      return project
        ? [await hostedWriteDestination(project, options, identity)]
        : notePullSpaces(projects(), identity)
    },
    async writeOptions(project: string | null): Promise<NoteWriteOptions> {
      const recordSpace = options.recordSpace ?? (await hostedWriteDestination(project, options))
      return { ...options, recordSpace }
    },
    async reapDestinations<T extends { project_name: string }>(
      rows: T[],
      registered: RegisteredProject[],
    ) {
      if (selected)
        return {
          destinations: new Map([[selected, rows]]),
          refusals: new Map<string, { reason: string }>(),
        }
      return partitionProjectRows(rows, registered, await hostedTaskIdentity(options), () =>
        Promise.reject(new Error('invariant: a note always names its project')),
      )
    },
    // A reap updates local rows by returned id in any space, so only acknowledgements differ.
    mirrorsAcknowledgement: selected === undefined,
  }
}

export function notePullSpaces(
  registered: Parameters<typeof taskProjectDestination>[1],
  identity: Parameters<typeof taskProjectDestination>[2],
): string[] {
  const spaces = new Set([identity.activeSpaceId])
  for (const project of registered) {
    const destination = taskProjectDestination(project.name, registered, identity)
    if ('destinationSpaceId' in destination) spaces.add(destination.destinationSpaceId)
  }
  return [...spaces]
}
