// concern: lifecycle change tree child names
/** Derives every externally visible child-resource name from the hosted tree id. */

export const MAX_DATABASE_CHILD_NAME_LENGTH = 63

export function changeTreeToken(treeId: string): string {
  const token = treeId.replaceAll('-', '').toLowerCase()
  if (!/^[0-9a-f]{32}$/.test(token)) throw new Error(`tree resource id ${treeId} is not a UUID`)
  return token
}

export function changeTreeComposeName(treeId: string): string {
  return `t_${changeTreeToken(treeId)}`
}

export function changeTreeDatabaseName(treeId: string, key: string): string {
  const name = `${changeTreeComposeName(treeId)}_${key}`
  if (!/^[a-z0-9_]+$/.test(key) || name.length > MAX_DATABASE_CHILD_NAME_LENGTH) {
    throw new Error(
      `database allocation key "${key}" must match [a-z0-9_]+ and make a child name no longer than ${MAX_DATABASE_CHILD_NAME_LENGTH} characters; rename the key in worktree.allocate.databases`,
    )
  }
  return name
}

export function changeTreeChildName(
  treeId: string,
  kind: 'compose' | 'database' | 'ports',
  key?: string,
): string {
  if (kind === 'ports') return 'ports'
  if (kind === 'compose') return changeTreeComposeName(treeId)
  if (key === undefined) throw new Error('database child naming requires its allocation key')
  return changeTreeDatabaseName(treeId, key)
}
