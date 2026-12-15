// concern: workflow-tree-files
/** Knows workflow-tree filesystem collection and application. Must not know stores, commands, projects, runs, or transports. */
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'
import {
  matchWorkflowTreePath,
  WORKFLOW_TREE_FOLDERS,
  WORKFLOW_TREE_ROOT,
  type WorkflowTreeFile,
  type WorkflowTreePlan,
} from './workflow-tree.ts'

function missing(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
}

function lstatIfPresent(path: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(path)
  } catch (error) {
    if (missing(error)) return null
    throw error
  }
}

function assertRealDirectory(path: string): void {
  const stat = lstatIfPresent(path)
  if (!stat) return
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new RefusalError(
      refusal('workflow.tree-path-not-directory', `refusing ${path}: not a real directory`, {
        kind: 'edit',
        text: `remove ${path} or replace it with a real directory, then retry`,
      }),
    )
  }
}

function assertWorkflowTreeDirectories(root: string): void {
  const workflows = resolve(root, WORKFLOW_TREE_ROOT)
  assertRealDirectory(workflows)
  for (const folder of WORKFLOW_TREE_FOLDERS) assertRealDirectory(resolve(workflows, folder))
}

function collectEntry(root: string, directory: string, name: string): WorkflowTreeFile {
  const relative = `${directory}/${name}`
  const path = resolve(root, relative)
  const stat = lstatSync(path)
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new RefusalError(
      refusal('workflow.tree-entry-not-file', `refusing ${path}: not a regular file`, {
        kind: 'edit',
        text: `remove ${path} or replace it with a regular file, then retry`,
      }),
    )
  }
  if (!matchWorkflowTreePath(relative)) {
    throw new RefusalError(
      refusal(
        'workflow.tree-entry-not-workflow-file',
        `refusing ${path}: not a workflow tree file`,
        { kind: 'edit', text: `move ${path} out of the workflow tree folders, then retry` },
      ),
    )
  }
  return { path: relative, body: readFileSync(path, 'utf8') }
}

export function collectWorkflowTree(root: string): WorkflowTreeFile[] {
  assertWorkflowTreeDirectories(root)
  const files: WorkflowTreeFile[] = []
  const directories = [...WORKFLOW_TREE_FOLDERS.map((folder) => `${WORKFLOW_TREE_ROOT}/${folder}`)]
  for (const relative of directories) {
    const directory = resolve(root, relative)
    if (!lstatIfPresent(directory)) continue
    for (const name of readdirSync(directory).sort()) files.push(collectEntry(root, relative, name))
  }
  return files
}

function assertPlanTargets(root: string, plan: WorkflowTreePlan): void {
  for (const path of [...plan.deletes, ...plan.writes.map((file) => file.path)]) {
    const target = resolve(root, path)
    const stat = lstatIfPresent(target)
    if (stat?.isSymbolicLink())
      throw new RefusalError(
        refusal('workflow.tree-target-symlink', `refusing ${target}: existing path is a symlink`, {
          kind: 'edit',
          text: `remove the symlink at ${target}, then retry`,
        }),
      )
  }
}

export function applyWorkflowTreePlan(root: string, plan: WorkflowTreePlan): void {
  assertWorkflowTreeDirectories(root)
  assertPlanTargets(root, plan)
  for (const path of plan.deletes) rmSync(resolve(root, path))
  for (const { path, body } of plan.writes) {
    const target = resolve(root, path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, body)
  }
}
