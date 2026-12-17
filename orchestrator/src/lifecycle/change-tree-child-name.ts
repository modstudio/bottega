// concern: lifecycle change tree child names
/** Derives every externally visible child-resource name from the hosted tree id. */

import {
  DATABASE_ALLOCATION_KEY_PATTERN,
  MAX_DATABASE_CHILD_NAME_LENGTH,
} from '../recipe/recipe-schema.ts'

const TREE_TOKEN_PATTERN = /^[0-9a-f]{32}$/
const COMPOSE_NAME_PATTERN = /^t_([0-9a-f]{32})$/
const DATABASE_NAME_PATTERN = /^t_([0-9a-f]{32})_[a-z0-9_]+$/

export function changeTreeToken(treeId: string): string {
  const token = treeId.replaceAll('-', '').toLowerCase()
  if (!TREE_TOKEN_PATTERN.test(token)) throw new Error(`tree resource id ${treeId} is not a UUID`)
  return token
}

export function changeTreeComposeName(treeId: string): string {
  return `t_${changeTreeToken(treeId)}`
}

export function changeTreeNameForToken(token: string): string {
  if (!TREE_TOKEN_PATTERN.test(token))
    throw new Error(`tree token ${token} is not 32 lowercase hex`)
  return `t_${token}`
}

export function changeTreeDatabaseName(treeId: string, key: string): string {
  const name = `${changeTreeComposeName(treeId)}_${key}`
  if (!DATABASE_ALLOCATION_KEY_PATTERN.test(key) || name.length > MAX_DATABASE_CHILD_NAME_LENGTH) {
    throw new Error(
      `database allocation key "${key}" must match [a-z0-9_]+ and make a child name no longer than ${MAX_DATABASE_CHILD_NAME_LENGTH} characters; rename the key in worktree.allocate.databases`,
    )
  }
  return name
}

export function changeTreeComposeToken(name: string): string | null {
  return COMPOSE_NAME_PATTERN.exec(name)?.[1] ?? null
}

export function changeTreeDatabaseToken(name: string): string | null {
  return DATABASE_NAME_PATTERN.exec(name)?.[1] ?? null
}

export function changeTreeLabelToken(label: string): string | null {
  return TREE_TOKEN_PATTERN.test(label) ? label : null
}
