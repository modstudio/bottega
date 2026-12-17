// concern: built-in Compose lifecycle decisions
/** Plans Compose identity and commands from plain values. Must not inspect Docker or execute commands. */

import { DOCKER_EXECUTABLE } from '../resources/docker-executable.ts'
import type { TrackedRecipe } from './recipe-schema.ts'

export type ComposeCommandPlan = {
  projectName: string
  up: string[]
  down: string[]
}

export function composeProjectName(projectName: string, rootRunId: string): string {
  const prefix = projectName
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/^[^a-z0-9]+/, '')
  return `${prefix ? `${prefix}-` : ''}orch-${rootRunId}`
}

export function composeCommandPlan(input: {
  recipe: TrackedRecipe
  projectName: string
  rootRunId: string
  explicitProjectName?: string
  mainComposeProjects: readonly string[]
}): ComposeCommandPlan | null {
  const compose = input.recipe.compose
  if (!compose) return null
  const projectName =
    input.explicitProjectName ?? composeProjectName(input.projectName, input.rootRunId)
  if (input.mainComposeProjects.includes(projectName)) {
    throw new Error(
      `derived Compose project ${projectName} belongs to a registered main checkout; change the registered project name so the derived worktree project is distinct`,
    )
  }
  const files = compose.files.flatMap((file) => ['-f', file])
  const envFile = compose.envFile ? ['--env-file', compose.envFile] : []
  return {
    projectName,
    up: [
      DOCKER_EXECUTABLE,
      'compose',
      '-p',
      projectName,
      ...files,
      ...envFile,
      'up',
      '-d',
      ...(compose.wait ? ['--wait'] : []),
    ],
    down: [
      DOCKER_EXECUTABLE,
      'compose',
      '-p',
      projectName,
      'down',
      '--volumes',
      '--remove-orphans',
    ],
  }
}
