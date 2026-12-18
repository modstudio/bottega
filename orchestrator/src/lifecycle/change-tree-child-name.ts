// concern: lifecycle change tree child names
/** Derives every externally visible child-resource name from the hosted tree id. */

import {
  DATABASE_ALLOCATION_KEY_PATTERN,
  MAX_DATABASE_CHILD_NAME_LENGTH,
} from '../recipe/recipe-schema.ts'

const TREE_TOKEN_PATTERN = /^[0-9a-f]{32}$/
const COMPOSE_NAME_PATTERN = /^t_([0-9a-f]{32})$/
const DATABASE_NAME_PATTERN = /^t_([0-9a-f]{32})_[a-z0-9_]+$/
const TEMPLATE_HASH_PATTERN = /^[0-9a-f]{64}$/
export const DATABASE_TEMPLATE_HASH_STEM_LENGTH = 12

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

/** Name a machine-local database template with the same identifier limits as tree databases. */
export function databaseTemplateName(project: string, key: string, hash: string): string {
  if (!TEMPLATE_HASH_PATTERN.test(hash))
    throw new Error('template schema hash must be 64 lowercase hex')
  if (!DATABASE_ALLOCATION_KEY_PATTERN.test(key))
    throw new Error(`database allocation key ${JSON.stringify(key)} must match [a-z0-9_]+`)
  const projectToken = project.toLowerCase().replace(/[^a-z0-9_]/g, '_')
  const name = `tpl_${projectToken}_${key}_${hash.slice(0, DATABASE_TEMPLATE_HASH_STEM_LENGTH)}`
  if (!projectToken || name.length > MAX_DATABASE_CHILD_NAME_LENGTH)
    throw new Error(
      `database allocation key ${JSON.stringify(key)} makes template database name ${name.length} characters, longer than ${MAX_DATABASE_CHILD_NAME_LENGTH}; use a shorter key`,
    )
  return name
}

export function databaseTemplateHashToken(
  name: string,
  project: string,
  key: string,
): string | null {
  const prefix = databaseTemplateName(project, key, '0'.repeat(64)).slice(
    0,
    -DATABASE_TEMPLATE_HASH_STEM_LENGTH,
  )
  const suffix = name.startsWith(prefix) ? name.slice(prefix.length) : ''
  return new RegExp(`^[0-9a-f]{${DATABASE_TEMPLATE_HASH_STEM_LENGTH}}$`).test(suffix)
    ? suffix
    : null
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
