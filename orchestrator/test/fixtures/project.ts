import type { RecordProject } from '../../../shared/record-project-contract.ts'
import type { RecordApiClient } from '../../src/record/record-api-client.ts'

type ProjectUpsertInput = Parameters<RecordApiClient['upsertProject']>[0]

export function hostedProjectFixture(
  input: Pick<RecordProject, 'id' | 'name' | 'spaceId' | 'spaceName'> & Partial<RecordProject>,
): RecordProject {
  return {
    keyPrefixes: [],
    stack: null,
    managedContext: false,
    landingBranch: null,
    color: null,
    colorDark: null,
    canon: true,
    settings: {},
    retiredAt: null,
    ...input,
  }
}

export function hostedGitProjectFixture(id: string, name: string): RecordProject {
  return hostedProjectFixture({
    id,
    name,
    spaceId: 'space-a',
    spaceName: 'Space A',
    keyPrefixes: ['ORG'],
    landingBranch: 'main',
    settings: { keyPrefixes: ['ORG'], trunk: 'main' },
  })
}

export function recordApiWithHostedProject(client: RecordApiClient, project: RecordProject) {
  const writes: ProjectUpsertInput[] = []
  return {
    writes,
    client: {
      ...client,
      listProjects: async () => [project],
      upsertProject: async (input: ProjectUpsertInput) => {
        writes.push(input)
        return { id: input.id, name: input.name }
      },
    } satisfies RecordApiClient,
  }
}

export function initializeGitHubRepository(path: string, repository: string): void {
  for (const argv of [
    ['git', 'init', '-b', 'main'],
    ['git', 'remote', 'add', 'origin', `git@github.com:${repository}.git`],
  ]) {
    const result = Bun.spawnSync(argv, { cwd: path, stderr: 'pipe' })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  }
}
