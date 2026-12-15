import { gitAt } from '../../shared/git.ts'
import type { AncestryAnswer } from '../../shared/lineage-answer.ts'
import { isAncestor } from '../../shared/lineage-git.ts'

function lineageRunner(cwd: string, args: readonly string[]) {
  const result = gitAt(cwd, [...args])
  if (result.timedOut)
    throw new Error(
      `git ${args.join(' ')} exceeded its bounded-call deadline; retry the note command`,
    )
  return {
    exitCode: result.code,
    output: [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n'),
  }
}

export function noteAncestry(cwd: string, ancestor: string, descendant: string): AncestryAnswer {
  return isAncestor(cwd, ancestor, descendant, lineageRunner)
}

export function noteGit(cwd: string, ...args: string[]): string | null {
  const result = gitAt(cwd, args)
  if (result.timedOut)
    throw new Error(
      `git ${args.join(' ')} exceeded its bounded-call deadline; retry the note command`,
    )
  return result.code === 0 ? result.stdout.trim() : null
}
