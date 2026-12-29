import { readFileSync } from 'node:fs'
import { gitAt } from '../../shared/git.ts'
import { assetPath } from '../../shared/install-root.ts'
import { conformingTaskDescription, conformingTaskTitle } from '../../shared/task-shape.ts'
import { projectOf, writeCommitKey } from './attribute.ts'
import { writeTransaction } from './db.ts'
import { projects } from './projects.ts'
import { createTask } from './task.ts'

export async function importTasks(
  file: string,
  selection?: { checkout: string; beforeImport(project: string): Promise<void> },
): Promise<number> {
  const checkout = selection?.checkout ?? assetPath()
  const project = projectOf(checkout)
  const prefix = projects().find((candidate) => candidate.name === project)?.settings
    .keyPrefixes?.[0]
  if (!project || !prefix) throw new Error('the local project must declare a key prefix')
  await selection?.beforeImport(project)
  const items = JSON.parse(readFileSync(file, 'utf8')) as {
    title: string
    opened: string
    closed: string | null
    shas: string[]
  }[]
  const log = gitAt(checkout, ['log', '--all', '--format=%H%x09%cI'])
  if (log.timedOut) {
    throw new Error('git log --all --format=%H%x09%cI exceeded its bounded-call deadline')
  }
  if (log.code !== 0) {
    throw new Error(
      `git log --all --format=%H%x09%cI failed: ${log.stderr.trim() || 'no error output'}`,
    )
  }
  const stamps = new Map(
    log.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('\t') as [string, string]),
  )
  const imported: Array<{ key: string; shas: string[] }> = []
  for (const item of items) {
    const row = await createTask(
      {
        project,
        title: conformingTaskTitle(item.title),
        body: conformingTaskDescription({
          objective: item.title,
          criteria: 'The imported work is recorded with its commits.',
          context: { lead: `Backfilled from commit history (${item.shas.length} commits).` },
        }),
        status: item.closed ? 'done' : 'open',
        openedAt: item.opened,
        closedAt: item.closed,
      },
      { skipDuplicateCheck: true },
    )
    imported.push({ key: row.key, shas: item.shas })
  }
  writeTransaction((conn) => {
    for (const item of imported)
      for (const sha of item.shas) {
        const at = stamps.get(sha)
        if (at) writeCommitKey(conn, { sha, repo: project, key: item.key, at })
      }
  })
  return items.length
}
