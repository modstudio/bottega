import { appendFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { spawnFixtureGitSync } from '../../test/fixtures/spawn.ts'
import { setDoc } from '../doc/docs.ts'
import { type ProjectSettings, upsertProject } from '../project/projects.ts'
import { type CanonMirrorPort, canonMirrorPortFor } from './canon-mirror.ts'

export function mirrorRepository(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), `${prefix}-`))
  spawnFixtureGitSync(['init', '-b', 'main'], { cwd: root })
  appendFileSync(
    join(root, '.git', 'config'),
    '\n[user]\n\temail = mirror@example.test\n\tname = Mirror Test\n',
  )
  spawnFixtureGitSync(['commit', '--allow-empty', '-m', 'fixture'], { cwd: root })
  return root
}

export async function registerManagedMirror(
  root: string,
  name: string,
  settings: Partial<ProjectSettings> = {},
): Promise<void> {
  installRecordApiClient(createMemoryRecordApiClient())
  upsertProject({
    recordId: newRecordId(),
    name,
    path: root,
    canon: true,
    settings: { managedContext: true, canonMirrorKey: 'DEV-1002', trunk: 'main', ...settings },
  })
  spawnFixtureGitSync(['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: root })
  await setDoc({
    scope: 'canon',
    subject: name,
    slug: 'AGENTS.md',
    title: 'AGENTS.md',
    body: 'Managed context.\n',
    reason: 'mirror ownership fixture',
    allowCanonBootstrap: true,
  })
}

export function mirrorFixturePort(
  root: string,
  overrides: Partial<CanonMirrorPort> = {},
): CanonMirrorPort {
  const systemCanonMirrorPort = canonMirrorPortFor({})
  const head = spawnFixtureGitSync(['rev-parse', 'HEAD'], { cwd: root }).stdout.toString().trim()
  return {
    ...systemCanonMirrorPort,
    fetch: () => {},

    refTip: () => head,
    treeDirty: systemCanonMirrorPort.treeDirty,
    unpushedCommitCount: systemCanonMirrorPort.unpushedCommitCount,
    resetTree: systemCanonMirrorPort.resetTree,
    lastPathCommit: systemCanonMirrorPort.lastPathCommit,
    remoteBranchTip: () => null,
    push: () => {},
    pullRequest: () => null,
    admitPullRequest: async () => {},
    openPullRequest: () => ({
      number: 7,
      url: 'https://example.test/pull/7',
      headSha: 'different-head',
    }),
    releaseRun: systemCanonMirrorPort.releaseRun,
    ...overrides,
  }
}
