// concern: phased recipe validation issues
/** Builds version-2 recipe issues without knowing the schema or resolved recipe validation. */

export const VERSION_1_COMMAND_KEYS = [
  'pre',
  'create',
  'refresh',
  'seeds',
  'serve',
  'destroy',
  'verifyDown',
  'provision',
] as const

type PhasedRecipeValidationDeclaration = Partial<
  Record<(typeof VERSION_1_COMMAND_KEYS)[number], unknown>
> & {
  allocate?: { ports?: string[]; databases?: Record<string, unknown> }
  phases?: {
    prepare?: { databases?: Record<string, unknown> }
    provision?: { steps: Array<{ undo?: unknown }> }
    start?: {
      services: Array<{
        name: string
        ports?: string[]
        ready: { tcp: string } | { exec: unknown }
      }>
    }
    teardown?: { steps: Array<{ undo?: unknown }> }
  }
}

type PhasedRecipeValidationIssue = { path: PropertyKey[]; message: string }

function commandKeyIssues(
  recipe: PhasedRecipeValidationDeclaration,
): PhasedRecipeValidationIssue[] {
  return VERSION_1_COMMAND_KEYS.filter((key) => recipe[key] !== undefined).map((key) => ({
    path: [key],
    message: `version-2 recipe: ${key} is not allowed beside phases; declare it in a phase`,
  }))
}

function databaseIssues(
  recipe: PhasedRecipeValidationDeclaration,
): PhasedRecipeValidationIssue[] {
  const allocated = new Set(Object.keys(recipe.allocate?.databases ?? {}))
  return Object.keys(recipe.phases?.prepare?.databases ?? {})
    .filter((key) => !allocated.has(key))
    .map((key) => ({
      path: ['phases', 'prepare', 'databases', key],
      message: `prepare database ${JSON.stringify(key)} must name an allocate.databases key`,
    }))
}

function stepIssues(recipe: PhasedRecipeValidationDeclaration): PhasedRecipeValidationIssue[] {
  const provision = (recipe.phases?.provision?.steps ?? []).flatMap((step, index) =>
    step.undo
      ? []
      : [
          {
            path: ['phases', 'provision', 'steps', index, 'undo'],
            message: 'provision phase steps must declare undo',
          },
        ],
  )
  const teardown = (recipe.phases?.teardown?.steps ?? []).flatMap((step, index) =>
    step.undo
      ? [
          {
            path: ['phases', 'teardown', 'steps', index, 'undo'],
            message: 'teardown phase steps may not declare undo',
          },
        ]
      : [],
  )
  return [...provision, ...teardown]
}

function serviceIssues(recipe: PhasedRecipeValidationDeclaration): PhasedRecipeValidationIssue[] {
  const ports = new Set(recipe.allocate?.ports ?? [])
  const names = new Set<string>()
  const issues: PhasedRecipeValidationIssue[] = []
  for (const [index, service] of (recipe.phases?.start?.services ?? []).entries()) {
    if (names.has(service.name)) {
      issues.push({
        path: ['phases', 'start', 'services', index, 'name'],
        message: `start service name must be unique: ${JSON.stringify(service.name)}`,
      })
    }
    names.add(service.name)
    for (const port of service.ports ?? []) {
      if (!ports.has(port)) {
        issues.push({
          path: ['phases', 'start', 'services', index, 'ports'],
          message: `start service port ${JSON.stringify(port)} must name an allocate.ports entry`,
        })
      }
    }
    if ('tcp' in service.ready && !ports.has(service.ready.tcp)) {
      issues.push({
        path: ['phases', 'start', 'services', index, 'ready', 'tcp'],
        message: `start readiness port ${JSON.stringify(service.ready.tcp)} must name an allocate.ports entry`,
      })
    }
  }
  return issues
}

export function phasedRecipeValidationIssues(
  recipe: PhasedRecipeValidationDeclaration,
): PhasedRecipeValidationIssue[] {
  return [
    ...commandKeyIssues(recipe),
    ...databaseIssues(recipe),
    ...stepIssues(recipe),
    ...serviceIssues(recipe),
  ]
}
