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

const COMPOSE_FILE_PRECEDENCE = [
  'compose.yaml',
  'compose.yml',
  'docker-compose.yml',
  'docker-compose.yaml',
] as const

/** Gather lifecycle stack facts from one caller-owned repository view. */
export function stackFileFacts(has: (relativePath: string) => boolean): StackFileFacts {
  return {
    bunLock: has('bun.lock'),
    bunLockb: has('bun.lockb'),
    composerLock: has('composer.lock'),
    packageLock: has('package-lock.json'),
    composeFile: COMPOSE_FILE_PRECEDENCE.find(has) ?? null,
  }
}

/** Infer only the lifecycle stacks whose complete adapters are declared. */
export function inferRecipeStack(facts: StackFileFacts): RecipeStack | null {
  if (facts.bunLock || facts.bunLockb) return 'bun'
  if (facts.composerLock && facts.composeFile) return 'php-docker'
  return null
}
