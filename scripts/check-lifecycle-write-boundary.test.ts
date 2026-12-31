import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lifecycleWriteBoundaryFindings } from './check-lifecycle-write-boundary.ts'

test('refuses lifecycle writes outside the record lifecycle adapter', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lifecycle-write-boundary-'))
  await mkdir(join(root, 'orchestrator/src/other'), { recursive: true })
  await writeFile(
    join(root, 'orchestrator/src/other/writer.ts'),
    "const statement = 'UPDATE lifecycle_change SET mode = ?'\n",
  )
  expect(await lifecycleWriteBoundaryFindings(root)).toEqual([
    'orchestrator/src/other/writer.ts:1: lifecycle table writes belong in orchestrator/src/record/record-lifecycle*.ts',
  ])
})

test('refuses a direct hosted lifecycle client while allowing tree creation identity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lifecycle-client-boundary-'))
  await mkdir(join(root, 'orchestrator/src/lifecycle'), { recursive: true })
  await mkdir(join(root, 'orchestrator/src/workflow'), { recursive: true })
  await writeFile(
    join(root, 'orchestrator/src/lifecycle/tree-creation-admission.ts'),
    "import { recordApiClient } from './record-api-client.ts'\nconst identity = await recordApiClient().whoami()\n",
  )
  await writeFile(
    join(root, 'orchestrator/src/workflow/workflow-cursor-worktrees.ts'),
    'lifecycleService(recordApiClient()).resources(selector, destination)\nlifecycleService(recordApiClientOver(request)).get(id, destination)\nauthenticatedRecordApiClient(token)\n',
  )
  expect(await lifecycleWriteBoundaryFindings(root)).toEqual([
    ...[1, 2, 3].map(
      (line) =>
        `orchestrator/src/workflow/workflow-cursor-worktrees.ts:${line}: lifecycle callers must not name a hosted record client; use selectLifecycleClient`,
    ),
  ])
})
