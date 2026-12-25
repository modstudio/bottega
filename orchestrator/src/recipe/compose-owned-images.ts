// concern: Compose project image reclamation
/** Removes only the images a released Compose project labeled as its own. */

import { DOCKER_EXECUTABLE } from '../resources/docker-executable.ts'

export type ImageCommand = (argv: string[]) => { ok: boolean; stdout: string; stderr: string }

/** Every Compose teardown path calls this after down succeeds; returned lines name what stayed. */
export function removeOwnedImages(projectName: string, execute: ImageCommand): string[] {
  const listed = execute([
    DOCKER_EXECUTABLE,
    'image',
    'ls',
    '--filter',
    `label=com.docker.compose.project=${projectName}`,
    '--format',
    '{{.Repository}}:{{.Tag}}\t{{.ID}}',
  ])
  if (!listed.ok)
    return [
      `could not list images for Compose project ${projectName}: ${listed.stderr || 'docker image ls failed'}`,
    ]
  const failures: string[] = []
  for (const line of listed.stdout.trim().split('\n').filter(Boolean)) {
    const [tag, id] = line.split('\t')
    const image = tag?.includes('<none>') ? id : tag
    if (!image) continue
    const removed = execute([DOCKER_EXECUTABLE, 'image', 'rm', image])
    if (!removed.ok)
      failures.push(
        `could not remove image ${image}: ${removed.stderr || 'docker image rm failed'}`,
      )
  }
  return failures
}
