// concern: architecture-manifest
/** Tracked-recipe module allowlists, kept beside the root manifest so it stays within its file ceiling. */
import { dirname, normalize } from 'node:path'

type RecipeModule = { file: string; allowed: string[] }

const module = (file: string, allowed: string[]): RecipeModule => ({
  file,
  allowed: allowed.map((target) =>
    target.startsWith('.') ? normalize(`${dirname(file)}/${target}`) : target,
  ),
})

export const recipeModules: RecipeModule[] = [
  module('orchestrator/src/recipe/recipe-snapshot.ts', [
    '../worktree/worktree-attribution.ts',
    '../database/db.ts',
    './tracked-recipe-types.ts',
  ]),
  module('orchestrator/src/recipe/recipe-relative-paths.ts', [
    'node:fs',
    '../worktree/worktree-lifecycle.ts',
    './recipe-loader.ts',
  ]),
  module('orchestrator/src/recipe/phased-recipe-validation.ts', []),
  module('orchestrator/src/recipe/database-template-plan.ts', [
    'node:crypto',
    'node:path',
    '../lifecycle/change-tree-child-name.ts',
    './database-identity.ts',
    './database-provision-plan.ts',
  ]),
  module('orchestrator/src/recipe/database-template.ts', [
    'node:fs',
    '../../../shared/state-directory.ts',
    '../project/project-lock.ts',
    './database-connection.ts',
    './database-provision.ts',
    './database-provision-plan.ts',
    './database-template-plan.ts',
    './recipe-schema.ts',
    './recipe-step.ts',
    './tracked-env-files.ts',
  ]),
  module('orchestrator/src/recipe/database-template-reclamation.ts', [
    'node:fs',
    'node:path',
    '../../../shared/brand.ts',
    '../../../shared/state-directory.ts',
    '../connection-password-redaction.ts',
    '../lifecycle/change-tree-child-name.ts',
    '../database/db.ts',
    '../project/project-read.ts',
    '../project/project-lock.ts',
    '../project/projects.ts',
    './database-connection.ts',
    './database-provision.ts',
    './database-provision-plan.ts',
    './database-template-plan.ts',
    './recipe-loader.ts',
    './recipe-schema.ts',
    './tracked-recipe-types.ts',
  ]),
  module('orchestrator/src/recipe/composer-container.ts', [
    'node:crypto',
    '../resources/docker-executable.ts',
    '../../../shared/brand.ts',
    '../../../shared/refusal.ts',
  ]),
  module('orchestrator/src/recipe/prepare-cache.ts', [
    'node:crypto',
    'node:fs',
    'node:path',
    '../../../shared/state-directory.ts',
    '../refusal-error.ts',
    './composer-container.ts',
  ]),
  module('orchestrator/src/recipe/provision-group-validation.ts', []),
  module('orchestrator/src/recipe/stack-adapters.ts', [
    '../repository-stack.ts',
    '../worktree/worktree-provision.ts',
    './composer-container.ts',
  ]),
  module('orchestrator/src/recipe/phased-recipe.ts', [
    '../lifecycle/change-tree-child-name.ts',
    '../repository-stack.ts',
    '../worktree/worktree-provision.ts',
    './recipe-schema.ts',
    './database-template-plan.ts',
    './stack-adapters.ts',
  ]),
  module('orchestrator/src/recipe/recipe-browser-host.ts', ['../../../shared/machine-config.ts']),
  module('orchestrator/src/recipe/recipe-executable-preflight.ts', ['./recipe-schema.ts']),
  module('orchestrator/src/recipe/env-file.ts', []),
  module('orchestrator/src/recipe/tracked-allocation-keys.ts', [
    '../resources/resource-claims.ts',
    './recipe-schema.ts',
  ]),
  module('orchestrator/src/recipe/tracked-allocation-claims.ts', [
    '../resources/resource-claims.ts',
    '../resources/resource-step-recorder.ts',
    './recipe-schema.ts',
    './tracked-allocation-keys.ts',
  ]),
  module('orchestrator/src/recipe/tracked-recipe-allocation.ts', [
    '../database/db.ts',
    '../resources/resource-claims.ts',
    './tracked-allocation-claims.ts',
    './tracked-allocation-keys.ts',
    './recipe-schema.ts',
    './tracked-recipe-types.ts',
  ]),
  module('orchestrator/src/recipe/database-allocation-matcher.ts', []),
  module('orchestrator/src/recipe/database-connection-observation.ts', [
    './database-allocation-matcher.ts',
    './database-connection.ts',
    './database-provision.ts',
    './database-provision-plan.ts',
    './recipe-loader.ts',
    './recipe-schema.ts',
  ]),
  module('orchestrator/src/recipe/database-inventory.ts', [
    './database-allocation-matcher.ts',
    './database-connection.ts',
    './database-provision.ts',
    './database-provision-plan.ts',
    './recipe-loader.ts',
    './recipe-schema.ts',
  ]),
]
