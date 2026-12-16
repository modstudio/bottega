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
