// concern: review lineage git adapter
/** Adapts review's injectable Git result to the lineage module's three-valued runner. */

import type { LineageGitRunner } from '../lineage/lineage-git.ts'

type ReviewGitRunner = (
  repo: string,
  args: string[],
) => { ok: boolean; out: string; err: string; exitCode?: number }

export function reviewLineageRunner(runner: ReviewGitRunner): LineageGitRunner {
  return (repo, args) => {
    const result = runner(repo, [...args])
    return {
      exitCode: result.exitCode ?? (result.ok ? 0 : -1),
      output: result.ok ? result.out : result.err,
    }
  }
}
