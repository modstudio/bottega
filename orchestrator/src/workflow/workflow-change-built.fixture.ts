// concern: workflow change built fixture
/** A repository on the fixture project's trunk with an empty branch DEV-CB-change. */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnFixtureGitSync } from '../../test/fixtures/spawn.ts'
import { testDatabaseFixture } from '../database/test-database.fixture.ts'
import { seedCurrentWorkflowTreeFixture } from './workflow-store.fixture.ts'

/** The tracked step catalogue, so the handoff runs the shipped `start` front matter. */
const database = testDatabaseFixture((d) => {
  seedCurrentWorkflowTreeFixture(d, [], 'change-built fixture')
})

const repositories: string[] = []

/** Each test file that builds fixtures runs this after every test. */
export function removeChangeFixtures(): void {
  for (const repository of repositories.splice(0))
    rmSync(repository, { recursive: true, force: true })
}

export function changeFixture() {
  const d = database()
  const repository = mkdtempSync(join(tmpdir(), 'workflow-change-built-'))
  repositories.push(repository)
  const git = (...args: string[]) => {
    const result = spawnFixtureGitSync(args, { cwd: repository })
    if (result.exitCode !== 0)
      throw new Error(
        `fixture git ${args.join(' ')} failed; run it in the fixture repository to see why`,
      )
  }
  git('init', '-b', 'develop')
  git('config', 'user.email', 'fixture@example.com')
  git('config', 'user.name', 'Fixture')
  writeFileSync(join(repository, 'file.txt'), 'base\n')
  git('add', 'file.txt')
  git('commit', '-m', 'base')
  git('checkout', '-b', 'DEV-CB-change')
  d.query("UPDATE project SET path=?,settings=? WHERE name='fixture'").run(
    repository,
    JSON.stringify({
      trunk: 'develop',
      tracker: { protocol: 'hub' },
      docs: { protocol: 'orch-docs' },
    }),
  )
  return {
    d,
    repository,
    commit: () => {
      writeFileSync(join(repository, 'file.txt'), 'changed\n')
      git('commit', '-am', 'change')
    },
  }
}
