// concern: standalone commit shape check
/** The entry of the one-file shape check another project runs under plain `node`. It knows the three places text is read from; the rules and wording are commit-shape's. It imports nothing that needs an install. */

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import {
  commitMessageText,
  commitShapeViolations,
  pullRequestShapeViolations,
  renderShapeRefusals,
  type ShapeViolation,
  type ViewedPullRequest,
  viewedPullRequestText,
} from './commit-shape.ts'

const REFUSED_EXIT_CODE = 3
const UNREADABLE_EXIT_CODE = 1
const READ_TIMEOUT_MS = 60_000
const USAGE = 'usage: --message <file> | --ci | --pr <number-or-url>'
const MERGE_GROUP_NUMBER = /\/pr-(\d+)-[^/]*$/

function read(command: string, args: string[]) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: READ_TIMEOUT_MS })
  const failure =
    result.error?.message ??
    (result.status === 0
      ? null
      : result.stderr.trim() || `ended by ${result.signal ?? result.status}`)
  return { stdout: result.stdout, failure }
}

function report(violations: ShapeViolation[], subject: string): number {
  const refused = renderShapeRefusals(violations.map((violation) => ({ violation, subject })))
  if (!refused) return 0
  console.error(refused)
  return REFUSED_EXIT_CODE
}

function checkMessage(file: string): number {
  const message = commitMessageText(readFileSync(file, 'utf8'))
  const ident = read('git', ['var', 'GIT_AUTHOR_IDENT'])
  const author = ident.failure === null ? ident.stdout.split(' <')[0] : null
  return report(commitShapeViolations(message, author), 'the commit')
}

function checkPullRequest(target: string): number {
  const args = ['pr', 'view', target, '--json', 'title,body,headRefName,baseRefName,author']
  const viewed = read('gh', args)
  if (viewed.failure !== null) throw new Error(`gh pr view ${target} failed: ${viewed.failure}`)
  const text = viewedPullRequestText(JSON.parse(viewed.stdout) as ViewedPullRequest)
  return report(pullRequestShapeViolations(text), 'the pull request')
}

type PullRequestEvent = {
  number?: number
  pull_request?: { number?: number }
  merge_group?: { head_ref?: string }
}

function eventPullRequestNumber(name: string, event: PullRequestEvent): string {
  const number =
    name === 'merge_group'
      ? MERGE_GROUP_NUMBER.exec(event.merge_group?.head_ref ?? '')?.[1]
      : (event.pull_request?.number ?? event.number)
  if (number === undefined) throw new Error(`the ${name} event names no pull request number`)
  return String(number)
}

function checkEvent(): number {
  const { GITHUB_EVENT_NAME: name, GITHUB_EVENT_PATH: path } = process.env
  if (!name) throw new Error('GITHUB_EVENT_NAME is not set; --ci runs inside GitHub Actions')
  if (name !== 'pull_request' && name !== 'merge_group') {
    console.log(`skipped: a ${name} event carries no pull request text`)
    return 0
  }
  if (!path) throw new Error('GITHUB_EVENT_PATH is not set; --ci runs inside GitHub Actions')
  const event = JSON.parse(readFileSync(path, 'utf8')) as PullRequestEvent
  return checkPullRequest(eventPullRequestNumber(name, event))
}

function main(args: string[]): number {
  const [mode, value, ...extra] = args
  if (extra.length === 0) {
    if (mode === '--ci' && value === undefined) return checkEvent()
    // A leading dash would reach `gh` as one of its own flags.
    if (value !== undefined && !value.startsWith('-')) {
      if (mode === '--message') return checkMessage(value)
      if (mode === '--pr') return checkPullRequest(value)
    }
  }
  throw new Error(USAGE)
}

try {
  process.exitCode = main(process.argv.slice(2))
} catch (error) {
  console.error(`the shape check could not run: ${error instanceof Error ? error.message : error}`)
  process.exitCode = UNREADABLE_EXIT_CODE
}
