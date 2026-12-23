import { dirname, normalize } from 'node:path'
import type { ImportBoundary } from './architecture-boundaries.ts'

const boundary = (
  name: string,
  file: string,
  allowed: string[],
  reason: string,
): ImportBoundary => ({
  name,
  file,
  allowed: allowed.map((target) =>
    target.startsWith('.') ? normalize(`${dirname(file)}/${target}`) : target,
  ),
  typeOnlyAllowed: [],
  reason,
})

export const recipeBoundarySpecs: ImportBoundary[] = [
  boundary(
    'prepare-cache-boundary',
    'orchestrator/src/recipe/prepare-cache.ts',
    [
      'node:crypto',
      'node:fs',
      'node:path',
      '../../../shared/state-directory.ts',
      '../refusal-error.ts',
      './composer-container.ts',
    ],
    'Keep prepared dependency filesystem policy independent of lifecycle rows and project registration.',
  ),
  boundary(
    'recipe-stack-adapters-boundary',
    'orchestrator/src/recipe/stack-adapters.ts',
    ['../repository-stack.ts', '../worktree/worktree-provision.ts', './composer-container.ts'],
    'Keep stack inference and adapter defaults pure and independent of filesystem and execution adapters.',
  ),
  boundary(
    'phased-recipe-boundary',
    'orchestrator/src/recipe/phased-recipe.ts',
    [
      '../repository-stack.ts',
      '../lifecycle/change-tree-child-name.ts',
      '../worktree/worktree-provision.ts',
      './database-template-plan.ts',
      './recipe-schema.ts',
      './stack-adapters.ts',
    ],
    'Keep phased recipe resolution pure and independent of filesystem and execution adapters.',
  ),
  boundary(
    'recipe-browser-host-boundary',
    'orchestrator/src/recipe/recipe-browser-host.ts',
    ['../../../shared/machine-config.ts'],
    'Keep machine-owned recipe lifecycle context independent of execution, persistence, and filesystem adapters.',
  ),
  boundary(
    'recipe-lifecycle-boundary',
    'orchestrator/src/recipe/recipe-lifecycle.ts',
    [
      'node:path',
      './compose-provision-plan.ts',
      './recipe-schema.ts',
      './recipe-step.ts',
      '../resources/docker-executable.ts',
    ],
    'Keep lifecycle planning pure and independent of execution, persistence, filesystem, and the register.',
  ),
  boundary(
    'recipe-loader-boundary',
    'orchestrator/src/recipe/recipe-loader.ts',
    [
      'node:fs',
      'node:path',
      '../../../shared/git-path-list.ts',
      '../git/git-environment.ts',
      './phased-recipe.ts',
      './database-template-plan.ts',
      './recipe-schema.ts',
      '../repository-stack.ts',
      '../../../shared/refusal.ts',
      '../../../shared/state-directory.ts',
      './composer-container.ts',
    ],
    'Keep tracked recipe loading independent of execution, persistence, and CLI concerns.',
  ),
  boundary(
    'recipe-schema-boundary',
    'orchestrator/src/recipe/recipe-schema.ts',
    [
      'zod',
      './database-provision-schema.ts',
      './phased-recipe-validation.ts',
      './recipe-exec-schema.ts',
      './provision-group-validation.ts',
    ],
    'Keep the recipe schema pure and independent of file, register, and execution concerns.',
  ),
  boundary(
    'recipe-step-boundary',
    'orchestrator/src/recipe/recipe-step.ts',
    [
      'node:path',
      '../worktree/worktree-template.ts',
      './recipe-schema.ts',
      '../resources/docker-executable.ts',
    ],
    'Keep recipe step execution independent of lifecycle, persistence, claims, and register concerns.',
  ),
]
