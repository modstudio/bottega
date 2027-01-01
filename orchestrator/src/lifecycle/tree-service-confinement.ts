// concern: SRT launch binding for a change-tree service

import { mkdirSync } from 'node:fs'
import { resolveRunsDirectory } from '../../../shared/state-directory.ts'
import { db } from '../database/db.ts'
import { type Project, projectsIncludingRetired } from '../project/projects.ts'
import { prepareRunTemp } from '../run/run-temp.ts'
import { runHarnessStateDir, runOwnedPaths, writingRunTempDir } from '../run-owned-paths.ts'
import { sandboxLaunchArgv } from '../sandbox/sandbox.ts'
import { treeServiceProfile } from '../sandbox/tree-service-profile.ts'

export type TreeServiceConfinement = {
  /** The service cannot be reached from this machine unless its ports are handed in. */
  closedNetwork: boolean
  launch(argv: string[], environment: Record<string, string>): Promise<string[]>
}

/** Prepare owned roots and bind every service command to its service-only SRT profile. */
export function createTreeServiceConfinement(input: {
  runId: string
  worktree: string
  agent: string
  project: Project
  serviceAddresses: readonly string[]
  logDirectory: string
}): TreeServiceConfinement {
  const paths = runOwnedPaths(input.runId, input.runId, resolveRunsDirectory(process.env))
  const temporaryDirectory = writingRunTempDir(paths.scratchDir)
  mkdirSync(paths.scratchDir, { recursive: true, mode: 0o700 })
  mkdirSync(runHarnessStateDir(paths.runtimeDir), { recursive: true, mode: 0o700 })
  mkdirSync(input.logDirectory, { recursive: true, mode: 0o700 })
  prepareRunTemp(temporaryDirectory)
  const profile = treeServiceProfile({
    worktree: input.worktree,
    runtimeDir: paths.runtimeDir,
    scratchDir: paths.scratchDir,
    project: input.project,
    registeredProjects: projectsIncludingRetired(db()),
    agent: input.agent,
    path: process.env.PATH,
    serviceAddresses: input.serviceAddresses,
    logDirectory: input.logDirectory,
  })
  return {
    // sandbox-runtime gives a command its own network namespace on Linux only.
    closedNetwork: process.platform === 'linux',
    launch: (argv, environment) =>
      sandboxLaunchArgv(profile, argv[0]!, argv.slice(1), temporaryDirectory, environment),
  }
}
