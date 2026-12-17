// concern: repository lifecycle stack inference
/** Pure stack identity and inference from repository file facts. Must not read files or know adapters. */

export type RecipeStack = 'bun' | 'php-docker'

export type StackFileFacts = {
  bunLock: boolean
  bunLockb: boolean
  composerLock: boolean
  packageLock: boolean
  composeFile: string | null
}

/** Infer only the lifecycle stacks whose complete adapters are declared. */
export function inferRecipeStack(facts: StackFileFacts): RecipeStack | null {
  if (facts.bunLock || facts.bunLockb) return 'bun'
  if (facts.composerLock && facts.composeFile) return 'php-docker'
  return null
}
