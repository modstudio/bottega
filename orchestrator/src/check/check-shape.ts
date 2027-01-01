// concern: commit and pull request shape check
/** Reads commit messages and pull request text, spends any override recorded for the branch and prints what is refused. The rules are the shared shape module's. */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  commitMessageText,
  commitShapeViolations,
  type PullRequestText,
  pullRequestShapeViolations,
  renderShapeRefusals,
  type ShapeCode,
  type ShapeViolation,
} from '../../../shared/commit-shape.ts'
import { gitAt } from '../../../shared/git.ts'
import { renderOverrideRemedy } from '../../../shared/override-vocabulary.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import { githubTokenEnvironmentForRepository } from '../config/github-token.ts'
import { projectAt } from '../project/projects.ts'
import { overrideRequestType, passRefusal } from '../refusal-override/refusal-override-pass.ts'

export const SHAPE_REFUSED_EXIT_CODE = 3

type Found = { violations: ShapeViolation[]; subject: string }

function passed(code: ShapeCode, branch: string | null): boolean {
  if (!branch) return false
  const subject = { kind: 'branch', id: branch }
  // A requested override that is refused says why; a record that cannot be read is no override.
  if (overrideRequestType(code)) return passRefusal(code, subject)
  try {
    return passRefusal(code, subject)
  } catch {
    return false
  }
}

/** The refusal text of the violations no override of the branch passes; empty when all pass. */
function shapeRefusalText(found: readonly Found[], branch: string | null): string {
  // One override passes every violation of its code, and is spent once.
  const passes = new Map<ShapeCode, boolean>()
  const passedOnce = (code: ShapeCode) => {
    const known = passes.get(code) ?? passed(code, branch)
    passes.set(code, known)
    return known
  }
  const refused = found.flatMap(({ violations, subject }) =>
    violations
      .filter((violation) => !passedOnce(violation.code))
      .map((violation) => ({ violation, subject })),
  )
  return renderShapeRefusals(refused, {
    remedy: (code) => ({
      kind: 'edit',
      text: renderOverrideRemedy({
        bin: PLATFORM_SLUG,
        code,
        subject: { kind: 'branch', id: branch ?? '<branch>' },
      }),
    }),
  })
}

/** The refusal of a check whose text could not be read, carrying what the reader said. */
function unreadable(command: string, detail: string | Buffer): Error {
  return new Error(
    renderRefusal(
      refusal('check.shape-unreadable', `${command} failed: ${detail.toString().trim()}`, {
        kind: 'edit',
        text: 'make the command succeed in this checkout, then rerun the shape check',
      }),
    ),
  )
}

/** Refuses pull request text before the pull request exists. */
export function assertPullRequestShape(text: PullRequestText): void {
  const refused = shapeRefusalText(
    [{ violations: pullRequestShapeViolations(text), subject: 'the pull request' }],
    text.head,
  )
  if (refused) throw new Error(refused)
}

const currentBranch = (cwd: string): string | null => {
  const result = gitAt(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  return result.code === 0 ? result.stdout.trim() : null
}

function messageFound(cwd: string, file: string): Found[] {
  const ident = gitAt(cwd, ['var', 'GIT_AUTHOR_IDENT'])
  const author = ident.code === 0 ? ident.stdout.split(' <')[0] : null
  const message = commitMessageText(readFileSync(resolve(cwd, file), 'utf8'))
  return [{ violations: commitShapeViolations(message, author), subject: 'the commit' }]
}

function rangeFound(cwd: string, range: string): Found[] {
  const log = gitAt(cwd, ['log', '--format=%h%x00%an%x00%B%x00', '--end-of-options', range])
  if (log.code !== 0) throw unreadable(`git log ${range}`, log.stderr)
  const fields = log.stdout.split('\0')
  const found: Found[] = []
  for (let index = 0; index + 2 < fields.length; index += 3) {
    found.push({
      violations: commitShapeViolations(fields[index + 2]!, fields[index + 1]),
      subject: `commit ${fields[index]!.trim()}`,
    })
  }
  return found
}

type ViewedPullRequest = {
  title: string
  body: string
  headRefName: string
  baseRefName: string
  author: { login: string; is_bot?: boolean }
}

/** `gh` names a bot `app/<name>` and flags it, where Git and the API name it `<name>[bot]`. */
export function viewedPullRequestText(viewed: ViewedPullRequest): PullRequestText {
  return {
    title: viewed.title,
    body: viewed.body,
    head: viewed.headRefName,
    base: viewed.baseRefName,
    author: viewed.author.is_bot ? `${viewed.author.login}[bot]` : viewed.author.login,
  }
}

async function githubEnvironment(cwd: string) {
  let project: ReturnType<typeof projectAt> = null
  try {
    project = projectAt(cwd)
  } catch {
    // CI has no register; `gh` then reads its own token.
  }
  return project ? githubTokenEnvironmentForRepository(cwd, project) : {}
}

async function viewPullRequest(cwd: string, target: string): Promise<PullRequestText> {
  const result = startBoundedSync(
    ['gh', 'pr', 'view', target, '--json', 'title,body,headRefName,baseRefName,author'],
    { budget: 'gh', cwd, env: { ...process.env, ...(await githubEnvironment(cwd)) } },
  )
  if (result.exitCode !== 0) throw unreadable(`gh pr view ${target}`, result.stderr)
  return viewedPullRequestText(JSON.parse(result.stdout.toString()) as ViewedPullRequest)
}

export type ShapeCheckTarget = { message?: string; range?: string; pr?: string }

/** Checks one of a message file, a revision range or a pull request; returns the exit code. */
export async function checkShape(target: ShapeCheckTarget, cwd: string): Promise<number> {
  if ([target.message, target.range, target.pr].filter((value) => value !== undefined).length !== 1)
    throw new Error(
      `${PLATFORM_SLUG} gate check shape takes exactly one of --message <file>, --range <a..b> or --pr <number-or-url>`,
    )
  let refused: string
  if (target.pr !== undefined) {
    const text = await viewPullRequest(cwd, target.pr)
    refused = shapeRefusalText(
      [{ violations: pullRequestShapeViolations(text), subject: 'the pull request' }],
      text.head,
    )
  } else {
    const found =
      target.message !== undefined
        ? messageFound(cwd, target.message)
        : rangeFound(cwd, target.range!)
    refused = shapeRefusalText(found, currentBranch(cwd))
  }
  if (!refused) return 0
  console.error(refused)
  return SHAPE_REFUSED_EXIT_CODE
}
