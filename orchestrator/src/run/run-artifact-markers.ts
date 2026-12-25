// concern: run-artifact-markers
/** Owns the lightweight marker protocol for run artifact publication. */

import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveRunsDirectory } from '../../../shared/state-directory.ts'

export const RUN_ARTIFACTS_PUBLISHING_FILE = 'artifacts-publishing'
export const RUN_ARTIFACTS_COMPLETE_FILE = 'artifacts-complete'

function runArtifactMarkerPath(
  id: string,
  markerFile: string,
  runsDir = resolveRunsDirectory(process.env),
): string {
  return join(runsDir, id, markerFile)
}

export function runArtifactsPublishingStartedAt(
  id: string,
  runsDir = resolveRunsDirectory(process.env),
): number | null {
  try {
    return statSync(runArtifactMarkerPath(id, RUN_ARTIFACTS_PUBLISHING_FILE, runsDir)).mtimeMs
  } catch {
    return null
  }
}

export function runArtifactsComplete(
  id: string,
  runsDir = resolveRunsDirectory(process.env),
): boolean {
  return existsSync(runArtifactMarkerPath(id, RUN_ARTIFACTS_COMPLETE_FILE, runsDir))
}

function writeRunArtifactMarker(
  id: string,
  markerFile: string,
  runsDir = resolveRunsDirectory(process.env),
): void {
  const path = runArtifactMarkerPath(id, markerFile, runsDir)
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, '')
  } catch (error) {
    console.error(
      `orch: run ${id} could not write ${markerFile}: ${String((error as Error)?.message ?? error)}`,
    )
  }
}

export function writeRunArtifactsPublishing(
  id: string,
  runsDir = resolveRunsDirectory(process.env),
): void {
  writeRunArtifactMarker(id, RUN_ARTIFACTS_PUBLISHING_FILE, runsDir)
}

/** Marks that no further artifact publication will happen, whether it succeeded or failed. */
export function writeRunArtifactsComplete(
  id: string,
  runsDir = resolveRunsDirectory(process.env),
): void {
  writeRunArtifactMarker(id, RUN_ARTIFACTS_COMPLETE_FILE, runsDir)
}
