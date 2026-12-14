// concern: review-pins
import type { Database } from 'bun:sqlite'
import { closeSync, openSync, readSync } from 'node:fs'
import { startBoundedSyncBytes } from '../../../shared/bounded-process.ts'
import { nulPathListArgs, splitNulPaths } from '../../../shared/git-path-list.ts'
import { db, writableDb } from '../database/db.ts'
import { isAncestor } from '../lineage/lineage-git.ts'
import { changeIdentity, withGitDiffFile, zeroContextChangeIdentity } from './change-identity.ts'
import { reviewLineageRunner } from './review-lineage-git.ts'
import type { CoverageGitRunner, ReviewChangeRange, RunRow } from './review-types.ts'

export const targetGitEnvironment = (repo: string) =>
  (
    require('../git/git-environment.ts') as typeof import('../git/git-environment.ts')
  ).targetGitEnvironment(repo)

export function reviewChangeRange(
  run: Pick<RunRow, 'base_commit' | 'input_tree' | 'head_commit' | 'review_ref' | 'changed_paths'>,
): ReviewChangeRange | null {
  if (!run.base_commit) return null
  if (run.changed_paths !== null && run.input_tree) {
    const paths = JSON.parse(run.changed_paths)
    if (!Array.isArray(paths) || paths.some((path) => typeof path !== 'string')) {
      throw new Error('run changed_paths is not a JSON array of paths')
    }
    return { from: run.base_commit, to: run.input_tree, paths }
  }
  // An implicit carried review has no explicit changed-path snapshot, but its
  // committed range is empty while the launch-time input tree contains the
  // reviewed overlay. Preserve that existing clean-review fallback.
  const fallback =
    run.head_commit === run.base_commit && run.input_tree
      ? run.input_tree
      : (run.head_commit ?? run.input_tree)
  return fallback ? { from: run.base_commit, to: fallback, paths: null } : null
}

export const pinRef = (runId: string) => `refs/orch/reviewed/${runId}`

export function storedChangePathSet(runId: string, database: Database): string[] | null {
  const row = database
    .query(
      `SELECT review.path_set FROM review_lens
       JOIN review ON review.record_id = review_lens.review_record_id
      WHERE review_lens.run_record_id=?`,
    )
    .get(runId) as { path_set: string | null } | null
  if (!row || row.path_set === null) return null
  const parsed = JSON.parse(row.path_set)
  if (!Array.isArray(parsed) || parsed.some((path) => typeof path !== 'string')) {
    throw new Error('review path_set is not a JSON array of paths')
  }
  return parsed
}

export function requireChangeIdentity(
  repo: string,
  from: string,
  to: string,
): { patchId: string; zeroContextPatchId: string; paths: string[]; message: string } {
  const paths = git(repo, nulPathListArgs(['diff', '--name-only', `${from}..${to}`]))
  const message = git(repo, ['log', '--format=%B', `${from}..${to}`])
  if (!paths.ok) throw new Error(`git diff --name-only ${from}..${to} failed: ${paths.err}`)
  const patchId = changeIdentity(
    (args, stdin, stdinFile) => git(repo, args, true, stdin, stdinFile),
    from,
    to,
  )
  const zeroContextPatchId = zeroContextChangeIdentity(
    (args, stdin, stdinFile) => git(repo, args, true, stdin, stdinFile),
    from,
    to,
  )
  return {
    patchId,
    zeroContextPatchId,
    paths: splitNulPaths(paths.out).sort(),
    message: message.ok ? message.out : '',
  }
}

export function measureChangeIdentity(
  repo: string,
  from: string,
  to: string,
): { patchId: string; zeroContextPatchId: string; paths: string[]; message: string } | null {
  try {
    return requireChangeIdentity(repo, from, to)
  } catch {
    return null
  }
}

export function git(
  repo: string,
  args: string[],
  _hermetic = false,
  stdin?: Uint8Array,
  stdinFile?: string,
): { ok: boolean; out: string; err: string; stdout: Uint8Array; exitCode: number } {
  const p = startBoundedSyncBytes(['git', ...args], {
    budget: 'git-plumbing',
    cwd: repo,
    env: targetGitEnvironment(repo),
    stdin,
    stdinFile,
  })
  return {
    ok: p.exitCode === 0,
    out: new TextDecoder().decode(p.stdout).trim(),
    err: p.stderr.trim() || `exit ${p.exitCode}`,
    stdout: p.stdout,
    exitCode: p.exitCode ?? -1,
  }
}

export function mapGitDiffSections<T>(
  repo: string,
  args: string[],
  map: (section: string) => T,
): T[] {
  return withGitDiffFile(
    (diffArgs) => git(repo, diffArgs),
    args,
    (diffPath) => {
      const mapped: T[] = []
      const decoder = new TextDecoder()
      const bytes = new Uint8Array(64 * 1024)
      const fd = openSync(diffPath, 'r')
      let pending = ''
      let section = ''
      const accept = (line: string) => {
        if (section && line.startsWith('diff --git ')) {
          mapped.push(map(section))
          section = ''
        }
        section += line
      }
      try {
        while (true) {
          const count = readSync(fd, bytes)
          if (count === 0) break
          pending += decoder.decode(bytes.subarray(0, count), { stream: true })
          let newline = pending.indexOf('\n')
          while (newline >= 0) {
            accept(pending.slice(0, newline + 1))
            pending = pending.slice(newline + 1)
            newline = pending.indexOf('\n')
          }
        }
        pending += decoder.decode()
        if (pending) accept(pending)
        if (section) mapped.push(map(section))
        return mapped
      } finally {
        closeSync(fd)
      }
    },
  )
}

export const reviewGit =
  (repo: string): CoverageGitRunner =>
  (args, stdin, stdinFile) =>
    git(repo, args, true, stdin, stdinFile)

export function projectPath(database: Database, name: string): string | null {
  return (
    (database.query('SELECT path FROM project WHERE name=?').get(name) as { path: string } | null)
      ?.path ?? null
  )
}

export function pinReviewedCommits(runs: RunRow[], database: Database): void {
  for (const run of runs) {
    if (!run.head_commit) continue
    const warn = (why: string) => {
      console.error(
        `warning: review run ${run.record_id} recorded but ${pinRef(run.record_id)} was not created: ` +
          why,
      )
    }
    try {
      const repo = run.repo ? projectPath(database, run.repo) : null
      if (!repo) {
        warn(`project ${run.repo ?? '(none)'} is not registered`)
        continue
      }
      if (!git(repo, ['cat-file', '-e', `${run.head_commit}^{commit}`]).ok) {
        warn(`commit ${run.head_commit} is missing from ${repo}`)
        continue
      }
      // branch-ref-guard: non-local refs/orch/
      const updated = git(repo, ['update-ref', pinRef(run.record_id), run.head_commit])
      if (!updated.ok) warn(`git update-ref failed: ${updated.err}`)
    } catch (cause) {
      warn(String((cause as Error)?.message ?? cause))
    }
  }
}

export type ReviewPin = {
  project: string
  runId: string
  reviewNumber: number
  commit: string
  completed: boolean
  superseded: boolean
  landed: boolean
  deleted: boolean
}

function reviewBranchLanded(
  project: { path: string },
  branch: string | null,
  trunk: string,
): boolean {
  if (
    !branch ||
    !trunk ||
    !git(project.path, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).ok
  ) {
    return false
  }
  const answer = isAncestor(
    project.path,
    `refs/heads/${branch}`,
    `refs/heads/${trunk}`,
    reviewLineageRunner(git),
  )
  if (answer.kind === 'cannot-tell') {
    throw new Error(`${answer.reason}; establish it with ${answer.establishingCommand}`)
  }
  return answer.kind === 'yes'
}

/** Inspect keepalive refs; pruning is an explicit act and never part of cleanup. */
export function reviewPins(prune = false, database: Database = db()): ReviewPin[] {
  if (prune) writableDb()
  const registered = new Map(
    (
      database.query('SELECT record_id, name, path, settings FROM project').all() as {
        record_id: string
        name: string
        path: string
        settings: string
      }[]
    ).map((project) => {
      let settings: Record<string, unknown> = {}
      try {
        settings = JSON.parse(project.settings)
      } catch {
        /* unreadable settings have no trunk */
      }
      return [project.record_id, { name: project.name, path: project.path, settings }] as const
    }),
  )
  const rows = database
    .query(
      `SELECT run.repo, run.project_record_id, run.branch, run.record_id AS run_record_id,
              rl.review_record_id, r.number AS review_number, r.completed_at
       FROM review_lens rl
       JOIN review r ON r.record_id=rl.review_record_id
       JOIN run ON run.record_id=rl.run_record_id
      WHERE run.head_commit IS NOT NULL
      ORDER BY run.repo, run.number`,
    )
    .all() as {
    repo: string | null
    project_record_id: string | null
    branch: string | null
    run_record_id: string
    review_record_id: string
    review_number: number
    completed_at: string | null
  }[]
  const pins: ReviewPin[] = []
  for (const row of rows) {
    if (!row.project_record_id) continue
    const project = registered.get(row.project_record_id)
    if (!project) continue
    const ref = git(project.path, ['rev-parse', '--verify', pinRef(row.run_record_id)])
    if (!ref.ok) continue
    const superseded = Boolean(
      database
        .query(
          `SELECT 1
         FROM review_lens newer_lens
         JOIN review newer ON newer.record_id=newer_lens.review_record_id
         JOIN run newer_run ON newer_run.record_id=newer_lens.run_record_id
        WHERE newer.number>? AND newer_run.project_record_id=? AND newer_run.branch IS ?
        LIMIT 1`,
        )
        .get(row.review_number, row.project_record_id, row.branch),
    )
    const trunk = typeof project.settings.trunk === 'string' ? project.settings.trunk.trim() : ''
    const landed = reviewBranchLanded(project, row.branch, trunk)
    let deleted = false
    if (prune && row.completed_at !== null && landed) {
      // branch-ref-guard: non-local refs/orch/
      const removal = git(project.path, ['update-ref', '-d', pinRef(row.run_record_id)])
      if (!removal.ok)
        throw new Error(`git update-ref -d ${pinRef(row.run_record_id)} failed: ${removal.err}`)
      deleted = true
    }
    pins.push({
      project: project.name,
      runId: row.run_record_id,
      reviewNumber: row.review_number,
      commit: ref.out,
      completed: row.completed_at !== null,
      superseded,
      landed,
      deleted,
    })
  }
  return pins
}
