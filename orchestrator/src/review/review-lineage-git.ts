// concern: review lineage git adapter
/** Adapts review's injectable Git result to the lineage module's three-valued runner. */

import type { LineageGitRunner } from '../lineage/lineage-git.ts'

export type ReviewGitResult = {
  ok: boolean
  out: string
  err: string
  stdout: Uint8Array
  exitCode: number
}

type ReviewGitRunner = (
  repo: string,
  args: string[],
) => ReviewGitResult

export function reviewLineageRunner(runner: ReviewGitRunner): LineageGitRunner {
  return (repo, args) => {
    const result = runner(repo, [...args])
    return {
      exitCode: result.exitCode,
      output: result.ok ? result.out : result.err,
    }
  }
}
