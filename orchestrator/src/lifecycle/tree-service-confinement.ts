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
    launch: (argv, environment) =>
      sandboxLaunchArgv(profile, argv[0]!, argv.slice(1), temporaryDirectory, environment),
  }
}

/** Keep a parent alive for the runtime's bwrap --die-with-parent. */
export function treeServiceLinuxParent(argv: string[]): string[] {
  // Stop signals this recorded group, which contains the bwrap monitor. The
  // sandbox starts a new session. The monitor's death kills its namespace init
  // through --die-with-parent, and Linux then kills the remaining sandbox processes.
  return ['sh', '-c', '"$@"; exit "$?"', 'sh', ...argv]
}
