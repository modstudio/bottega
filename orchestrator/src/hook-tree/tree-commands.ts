// concern: hook-tree
/** Owns hook-tree command behavior. Must not know CLI grammar. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { openLandingTree } from '../landing-tree/tree.ts'
import { projectAt } from '../project/projects.ts'
import { createHookTree } from '../run/run-hook-tree-provision.ts'
import { bindTaskKeyWorktree } from '../workflow/workflow-cursor-binding.ts'
import { removeHookTree } from './tree.ts'
export async function treeCreateCommand(
  options: {
    cwd: string
    name: string
    key?: string
    cursor?: string
    base?: string
    seed?: string
  },
  presentation: { writePath(path: string): void; error(message: string): void },
): Promise<void> {
  const key = options.key
  if ((key !== undefined) === (options.cursor !== undefined) || key === '')
    throw new Error(
      `use exactly one of --key and --cursor; run ${PLATFORM_SLUG} tree create --name <text> --key <KEY> or pass --cursor <n>`,
    )
  if (options.cursor !== undefined) {
    const cursor = Number(options.cursor)
    if (!/^\d+$/.test(options.cursor) || !Number.isSafeInteger(cursor) || cursor < 1)
      throw new Error('--cursor must be a positive flow number')
    const { path } = await createHookTree({
      ...options,
      cursor,
      reportServices: presentation.error,
    })
    presentation.writePath(path)
    return
  }
  const project = projectAt(options.cwd)
  if (!project) {
    throw new Error(
      `cwd ${options.cwd} is not inside a registered project; run ${PLATFORM_SLUG} project list and retry with --cwd inside one of its paths`,
    )
  }
  const { path, branch, changeId } = await createHookTree({ ...options, key: key! })
  presentation.writePath(path)
  let result: Awaited<ReturnType<typeof bindTaskKeyWorktree>>
  try {
    result = await bindTaskKeyWorktree({
      project: project.name,
      key: key!,
      worktree: path,
      branch,
      change: changeId,
    })
  } catch (error) {
    presentation.error(
      `workflow cursor for task ${key} argument binding failed: ${String((error as Error)?.message ?? error)}`,
    )
    return
  }
  if (result.action === 'ambiguous') {
    presentation.error(
      `worktree was not bound: task ${key} has multiple open workflow cursors (${result.cursors.join(', ')})`,
    )
  }
  if (result.action === 'refused') presentation.error(result.warning)
}

export async function treeRemoveCommand(
  path: string,
  presentation: { log(value: string): void },
): Promise<void> {
  for (const notice of await removeHookTree(path)) presentation.log(notice)
}

export async function treeStartCommand(
  path: string,
  services: readonly string[] | undefined,
  presentation: { log(value: string): void },
): Promise<void> {
  const { startTreeServicesAtPath } = await import('../lifecycle/tree-service-adapter.ts')
  for (const result of await startTreeServicesAtPath(path, services))
    presentation.log(
      `${result.flow === undefined ? '' : `flow ${result.flow} `}${result.name}: ${result.status}`,
    )
}

export async function treeOpenCommand(
  runId: string,
  seed: string | undefined,
  presentation: { log(value: string): void; error(message: string): void },
): Promise<void> {
  const opened = await openLandingTree(runId, seed)
  if (opened.warning) presentation.error(opened.warning)
  presentation.log(`tree: ${opened.path}`)
  presentation.log(`branch: ${opened.branch}`)
  presentation.log(`tip: ${opened.tip}`)
  presentation.log(`release: ${PLATFORM_SLUG} tree remove ${opened.path}`)
}
