// concern: task document put
/** The one write of a task's typed document: creates it, or revises the one the task has at the version the caller read. Knows the create and update services; must not know a surface or a store. */
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { handoffSetCommand } from '../../shared/context-item-vocabulary.ts'
import {
  isTaskDocumentType,
  TASK_DOCUMENT_TYPES,
  taskDocumentTitle,
} from '../../shared/task-document-shape.ts'
import {
  createTaskDocument,
  getTaskDocument,
  listTaskDocuments,
  updateTaskDocument,
} from './task-document.ts'
import { roleHolder } from './task-document-role.ts'
import type { TaskDocument } from './task-document-types.ts'
import type { TaskScope } from './task-identity.ts'
import type { HostedTaskWriteOptions } from './task-write-destination.ts'

const putCommand = (key: string, role: string) =>
  `${PLATFORM_SLUG} task doc put ${key} --role ${role} --body-file <path>`

const handoffRemedy = (key: string) => `write a handoff with \`${handoffSetCommand(key)}\``

/** No document verb gives a document the handoff role; a handoff is a context item. */
export function assertSetVerbRole(reference: string, role: unknown): void {
  if (role !== 'handoff') return
  const key = /^([A-Z][A-Z0-9]*-\d+)\//i.exec(reference)?.[1]?.toUpperCase() ?? '<KEY>'
  throw new Error(`a handoff is no task document; ${handoffRemedy(key)}`)
}

/** `task doc new` writes no typed document, which `put` does, and no handoff. */
export function assertNewVerbRole(key: string, role: unknown): void {
  if (role === 'handoff')
    throw new Error(`task doc new writes no handoff document; ${handoffRemedy(key.toUpperCase())}`)
  if (!isTaskDocumentType(role)) return
  throw new Error(
    `task doc new writes no ${role} document; write it with \`${putCommand(key.toUpperCase(), role)}\``,
  )
}

export async function putTaskDocument(
  input: { task: string; role: string; body: string; expectedVersion?: string },
  scope: TaskScope = {},
  options: { hosted?: HostedTaskWriteOptions } = {},
): Promise<{ document: TaskDocument; created: boolean }> {
  const { role, body, expectedVersion } = input
  const key = input.task.toUpperCase()
  if (!isTaskDocumentType(role)) {
    const remedy =
      role === 'handoff'
        ? handoffRemedy(key)
        : `name a type: \`${putCommand(key, `<${TASK_DOCUMENT_TYPES.join('|')}>`)}\``
    throw new Error(
      `task doc put writes ${TASK_DOCUMENT_TYPES.join(', ')}, not '${role}'; ${remedy}`,
    )
  }
  const documents = await listTaskDocuments(key, scope, options.hosted)
  const holder = roleHolder(documents, role)
  if (!holder) {
    if (expectedVersion !== undefined)
      throw new Error(
        `task ${key} has no ${role} document for version ${expectedVersion}; create it with \`${putCommand(key, role)}\``,
      )
    const title = taskDocumentTitle(role)
    const document = await createTaskDocument({ task: key, title, body, role }, scope, options)
    return { document, created: true }
  }
  const current = await getTaskDocument(holder.label, scope, options.hosted)
  if (expectedVersion !== current.version) {
    const condition =
      expectedVersion === undefined
        ? `${current.label} is already the ${role} document of task ${key}`
        : `${current.label} changed since version ${expectedVersion}`
    throw new Error(
      `${condition}; read it, then revise it with \`${putCommand(key, role)} --version ${current.version}\``,
    )
  }
  const document = await updateTaskDocument(
    current.label,
    { body, expectedVersion },
    { hosted: options.hosted, scope },
  )
  return { document, created: false }
}
