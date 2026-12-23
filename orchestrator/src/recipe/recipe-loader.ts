// concern: tracked worktree recipe loading
/** Knows how to resolve, read, parse, and validate one tracked recipe, and the base a project's lifecycle declares. Must not execute it or know register persistence. */
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { nulPathListArgs, splitNulPaths } from '../../../shared/git-path-list.ts'
import { renderRefusal } from '../../../shared/refusal.ts'
import { resolveStateRoot } from '../../../shared/state-directory.ts'
import { git, gitOk, resolveBase } from '../git/git-environment.ts'
import { inferRecipeStack, type StackFileFacts, stackFileFacts } from '../repository-stack.ts'
import { phpLineFromComposerJson } from './composer-container.ts'
import type { SchemaFile } from './database-template-plan.ts'
import { resolveConfigDocument } from './phased-recipe.ts'
import { configDocumentSchema, isVersion2Recipe, type TrackedRecipe } from './recipe-schema.ts'

export type LoadTrackedRecipeResult =
  | { ok: true; recipe: TrackedRecipe | null }
  | { ok: false; errors: string[] }

export function recipePointerErrors(recipePath: string): string[] {
  if (!recipePath.trim()) return ['recipe path rule: recipePath must be a non-empty relative path']
  if (isAbsolute(recipePath) || recipePath.split(/[\\/]+/).includes('..')) {
    return [
      'recipe path rule: recipePath must be relative to the project root and contain no .. segment',
    ]
  }
  return []
}

export function loadTrackedRecipe(
  projectPath: string,
  recipePath: string,
  projectName?: string,
): LoadTrackedRecipeResult {
  const pointerErrors = recipePointerErrors(recipePath)
  if (pointerErrors.length) return { ok: false, errors: pointerErrors }
  const path = resolve(projectPath, recipePath)
  let source: string
  try {
    source = readFileSync(path, 'utf8')
  } catch (error) {
    return {
      ok: false,
      errors: [
        `tracked recipe ${path} could not be read: ${String((error as Error)?.message ?? error)}`,
      ],
    }
  }
  return parseTrackedRecipe(
    source,
    path,
    stackFileFacts((relativePath) => existsSync(join(projectPath, relativePath))),
    existsSync(join(projectPath, 'composer.json'))
      ? readFileSync(join(projectPath, 'composer.json'), 'utf8')
      : null,
    (globs) => schemaFilesFromTree(projectPath, globs),
    projectName,
  )
}

function schemaFilesFromTree(root: string, globs: readonly string[]): SchemaFile[] {
  return trackedSchemaFiles(root, globs, nulPathListArgs(['ls-files']), (path) =>
    readFileSync(join(root, path)),
  )
}

function trackedSchemaFiles(
  root: string,
  globs: readonly string[],
  listingArgs: readonly string[],
  read: (path: string) => string | Uint8Array,
): SchemaFile[] {
  const paths = splitNulPaths(git([...listingArgs], root))
    .filter((path) => globs.some((glob) => new Bun.Glob(glob).match(path)))
    .sort()
  return paths.map((path) => ({ path, contents: read(path) }))
}

function parseTrackedRecipe(
  source: string,
  label: string,
  fileFacts: StackFileFacts,
  composerJson: string | null,
  schemaFiles?: (globs: readonly string[]) => readonly SchemaFile[],
  projectName?: string,
): LoadTrackedRecipeResult {
  let parsed: unknown
  try {
    parsed = Bun.JSONC.parse(source)
  } catch (error) {
    return {
      ok: false,
      errors: [
        `tracked recipe ${label} could not be parsed as JSONC: ${String((error as Error)?.message ?? error)}`,
      ],
    }
  }
  const result = configDocumentSchema.safeParse(parsed)
  if (result.success) {
    try {
      const inferredStack = inferRecipeStack(fileFacts)
      const declaredStack =
        result.data.worktree && isVersion2Recipe(result.data.worktree)
          ? result.data.worktree.stack
          : undefined
      const effectiveStack = declaredStack ?? inferredStack
      const phpLineDecision =
        effectiveStack === 'php-docker' ? phpLineFromComposerJson(composerJson ?? '{}') : null
      if (phpLineDecision !== null && typeof phpLineDecision !== 'string') {
        throw new Error(renderRefusal(phpLineDecision))
      }
      const uid = process.getuid?.()
      const gid = process.getgid?.()
      if (effectiveStack === 'php-docker' && (uid === undefined || gid === undefined)) {
        throw new Error('could not resolve the host uid and gid for the php-docker stack')
      }
      const resolved = resolveConfigDocument(result.data, {
        ...fileFacts,
        inferredStack,
        platform: process.platform,
        phpLine: phpLineDecision,
        uid: uid ?? 0,
        gid: gid ?? 0,
        composerCacheDir: join(resolveStateRoot(process.env), 'composer-cache'),
        schemaFiles,
        projectName,
      })
      return { ok: true, recipe: resolved.worktree ?? null }
    } catch (error) {
      return {
        ok: false,
        errors: [`tracked recipe ${label}: ${String((error as Error)?.message ?? error)}`],
      }
    }
  }
  return {
    ok: false,
    errors: result.error.issues.map((issue) => {
      const at = issue.path.length ? `${issue.path.join('.')}: ` : ''
      const message =
        issue.code === 'unrecognized_keys'
          ? `unknown-key rule: unknown key ${issue.keys.map((key) => `"${key}"`).join(', ')}`
          : issue.message
      return `tracked recipe ${label}: ${at}${message}`
    }),
  }
}

export function loadRecipeAtBase(input: {
  recipePath: string
  repoRoot: string
  baseRef?: string
  projectName?: string
}): {
  base: string
  recipe: TrackedRecipe
  /**
   * The `baseRef` the recipe read at `base` declared; null when it named none.
   *
   * Taken from the FIRST read, before the base a recipe names is followed, so
   * it answers what the recipe at `base` says rather than what the commit it
   * points at happens to repeat. A recipe that names a base is not repeated
   * there in general: the commit it points at may name none.
   */
  declaredBaseRef: string | null
  snapshot: { source: { path: string; commit: string }; recipe: TrackedRecipe }
} {
  const pointer = input.recipePath
  let base = input.baseRef
    ? resolveBase(input.repoRoot, input.baseRef)
    : git(['rev-parse', 'HEAD'], input.repoRoot)
  const read = () => {
    let source: string
    try {
      source = git(['show', `${base}:${pointer}`], input.repoRoot)
    } catch (error) {
      throw new Error(
        `tracked recipe ${pointer} at ${base} could not be read: ${String((error as Error)?.message ?? error)}`,
      )
    }
    const fileFacts = stackFileFacts(
      (relativePath) =>
        gitOk(['cat-file', '-e', `${base}:${relativePath}`], input.repoRoot) !== null,
    )
    const schemaFiles = (globs: readonly string[]): SchemaFile[] =>
      trackedSchemaFiles(
        input.repoRoot,
        globs,
        nulPathListArgs(['ls-tree', '-r', '--name-only', base]),
        (path) => git(['show', `${base}:${path}`], input.repoRoot),
      )
    const loaded = parseTrackedRecipe(
      source,
      `${pointer} at ${base}`,
      fileFacts,
      gitOk(['show', `${base}:composer.json`], input.repoRoot),
      schemaFiles,
      input.projectName,
    )
    if (!loaded.ok) throw new Error(loaded.errors.join('\n'))
    return loaded.recipe ?? { create: [] }
  }
  let recipe = read()
  const declaredBaseRef = recipe.baseRef ?? null
  if (!input.baseRef && recipe.baseRef) {
    base =
      gitOk(['rev-parse', recipe.baseRef], input.repoRoot) ??
      git(['rev-parse', 'HEAD'], input.repoRoot)
    recipe = read()
  }
  return {
    base,
    recipe,
    declaredBaseRef,
    snapshot: { source: { path: pointer, commit: base }, recipe },
  }
}

/**
 * The base a project's lifecycle declares for a new tree; null when it names
 * none.
 *
 * A declared recipe carries `baseRef` so a project that branches from
 * `origin/develop` can say so, and the register's inline recipe and the tracked
 * recipe are two spellings of one declaration: a base named in either is the
 * project's own floor, and creation follows it. Both spellings are passed in
 * rather than looked up, because which project declares which belongs to the
 * register and not here.
 *
 * The tracked recipe's declaration comes from the read at `repoRoot`'s HEAD,
 * before the base it names is followed, because following it lands on a commit
 * whose recipe may name nothing.
 *
 * A recipe that cannot be read here is not refused here: creation reads the
 * same file for real and reports its own refusal, so this falls open to null.
 */
export function declaredRecipeBaseRef(input: {
  /** The register's inline recipe, when the project declares one. */
  registerRecipe?: { baseRef?: string } | null
  /** The tracked recipe pointer, when the project declares one. */
  recipePath?: string | null
  /** The repository the tracked recipe is read in. */
  repoRoot: string
}): string | null {
  if (input.registerRecipe?.baseRef) return input.registerRecipe.baseRef
  if (!input.recipePath) return null
  try {
    return loadRecipeAtBase({ recipePath: input.recipePath, repoRoot: input.repoRoot })
      .declaredBaseRef
  } catch {
    return null
  }
}
