// concern: lifecycle change child orphan report
/** Classifies bounded machine inventories without deleting unattributed resources. */

import {
  changeTreeComposeToken,
  changeTreeDatabaseToken,
  changeTreeLabelToken,
} from './change-tree-child-name.ts'

export type ChangeChildInventory = {
  compose: readonly string[]
  database: readonly string[]
  ports: readonly { allocationKey: string; label: string }[]
}

export type ChangeChildOrphan = {
  kind: 'compose' | 'database' | 'ports'
  name: string
  treeToken: string
}

export function unknownChangeTreeChildren(
  knownTreeTokens: ReadonlySet<string>,
  inventory: ChangeChildInventory,
): ChangeChildOrphan[] {
  const found: ChangeChildOrphan[] = []
  for (const [kind, names] of [
    ['compose', inventory.compose],
    ['database', inventory.database],
  ] as const) {
    for (const name of names.slice(0, 1_000)) {
      const treeToken =
        kind === 'compose' ? changeTreeComposeToken(name) : changeTreeDatabaseToken(name)
      if (treeToken && !knownTreeTokens.has(treeToken)) found.push({ kind, name, treeToken })
    }
  }
  for (const lease of inventory.ports.slice(0, 1_000)) {
    if (
      lease.allocationKey.startsWith('ports:') &&
      changeTreeLabelToken(lease.label) &&
      !knownTreeTokens.has(lease.label)
    )
      found.push({ kind: 'ports', name: lease.allocationKey, treeToken: lease.label })
  }
  return found
}
