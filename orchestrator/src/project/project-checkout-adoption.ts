// concern: project-checkout-adoption
/** Gathers checkout evidence and registers hosted projects found under the clone root. */

import { existsSync, realpathSync, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { credentialMachineTrustCommands } from '../../../shared/credential-machine-trust.ts'
import { gitAt } from '../../../shared/git.ts'
import { readHostedConfigIdentity } from '../../../shared/hosted-config-space.ts'
import { readMachineValue } from '../../../shared/machine-config.ts'
import { declaredTrunk } from '../../../shared/project-trunk.ts'
import type { RecordProject } from '../../../shared/record-project-contract.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import { recordApiClient } from '../record/record-api-client.ts'
import { recordMemberships, requireRecordSpaceMembership } from '../record/record-space.ts'
import {
  decideProjectCheckoutAdoptions,
  isNotProjectCheckoutRegistrationCandidate,
  type ProjectCheckoutFacts,
} from './project-checkout-adoption-decision.ts'
import { type AddProjectInput, addProject } from './project-commands.ts'
import type { ProjectSettings } from './project-settings.ts'
import { projects, sniffStack } from './projects.ts'

export type ProjectCheckoutAdoptionReport =
  | { status: 'registered'; message: string }
  | { status: 'missing'; message: string }
  | { status: 'refused'; message: string }

export function hostedProjectAddInput(project: RecordProject, path: string): AddProjectInput {
  return {
    path,
    name: project.name,
    stack: project.stack ?? sniffStack(path),
    canon: project.canon ?? true,
    settings: (project.settings ?? {}) as ProjectSettings,
    selectedSpace: project.spaceId,
  }
}

export function missingCheckoutMessage(input: {
  name: string
  space: string
  path: string
}): string {
  return `${input.name} is in space ${input.space} but not checked out at ${input.path}; clone it there, or register a checkout kept elsewhere with: ${PLATFORM_SLUG} project add <path> --name ${input.name}`
}

function gitValue(path: string, args: string[], description: string): string {
  const result = gitAt(path, args, { budget: 'git-probe' })
  if (result.timedOut) {
    throw new Error(
      `git timed out while reading ${description}; run \`git -C ${path} ${args.join(' ')}\`, fix the checkout, then sign in again`,
    )
  }
  if (result.code !== 0) return ''
  return result.stdout.trim()
}

function checkoutFacts(path: string): ProjectCheckoutFacts {
  if (!existsSync(path)) {
    return {
      directoryExists: false,
      topLevel: false,
      linkedWorktree: false,
      bareRepository: false,
      originUrl: false,
    }
  }
  try {
    if (!statSync(path).isDirectory()) {
      return {
        directoryExists: true,
        topLevel: false,
        linkedWorktree: false,
        bareRepository: false,
        originUrl: false,
        refusal: `the candidate path is not a directory; move it aside, check out the project at ${path}, then sign in again`,
      }
    }
    const absolute = realpathSync(path)
    const top = gitValue(
      path,
      ['rev-parse', '--path-format=absolute', '--show-toplevel'],
      'the work-tree top',
    )
    const inside = gitValue(path, ['rev-parse', '--is-inside-work-tree'], 'work-tree membership')
    const bare = gitValue(path, ['rev-parse', '--is-bare-repository'], 'bare-repository state')
    const gitDir = gitValue(
      path,
      ['rev-parse', '--path-format=absolute', '--git-dir'],
      'the git directory',
    )
    const commonDir = gitValue(
      path,
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      'the git common directory',
    )
    const linkedRoot = commonDir ? join(commonDir, 'worktrees') : ''
    return {
      directoryExists: true,
      topLevel: inside === 'true' && Boolean(top) && realpathSync(top) === absolute,
      linkedWorktree: Boolean(gitDir && linkedRoot && gitDir.startsWith(`${linkedRoot}${sep}`)),
      bareRepository: bare === 'true',
      originUrl: Boolean(
        gitValue(path, ['config', '--get', 'remote.origin.url'], 'remote.origin.url'),
      ),
    }
  } catch (error) {
    return {
      directoryExists: true,
      topLevel: false,
      linkedWorktree: false,
      bareRepository: false,
      originUrl: false,
      refusal: `${error instanceof Error ? error.message : String(error)}; inspect the checkout at ${path}, then sign in again`,
    }
  }
}

type ProjectCheckoutAdoptionDependencies = {
  readPinnedIdentity: typeof readHostedConfigIdentity
  readCloneRoot: () => string
}

const projectCheckoutAdoptionDependencies: ProjectCheckoutAdoptionDependencies = {
  readPinnedIdentity: readHostedConfigIdentity,
  readCloneRoot: () => resolve(readMachineValue('projects.clone_root')),
}

async function hostedProjectContext(pinned: { spaceId: string }) {
  const client = recordApiClient()
  const identity = await recordMemberships(client)
  const spaceName =
    identity.memberships.find(({ spaceId }) => spaceId === pinned.spaceId)?.slug ?? pinned.spaceId
  const hostedProjects = await client.listProjects({ destinationSpaceId: pinned.spaceId })
  return { hostedProjects, spaceName }
}

/** Read clone-ready hosted project facts with filesystem paths resolved at the I/O edge. */
export async function readHostedProjectCloneCandidates() {
  const pinned = readHostedConfigIdentity()
  if (!pinned) return { hostedProjectNames: [], candidates: [] }
  const { hostedProjects, spaceName } = await hostedProjectContext(pinned)
  const cloneRoot = projectCheckoutAdoptionDependencies.readCloneRoot()
  const localProjectNames = new Set(
    [...projects(), ...projects({ retired: true })].map((project) => project.name),
  )
  const candidates = hostedProjects
    .filter(({ retiredAt }) => !retiredAt)
    .map((project) => {
      const { name, repository } = project
      const path = join(cloneRoot, name)
      return {
        name,
        repository: repository ?? null,
        path,
        spaceName,
        existingTarget: existsSync(path),
        alreadyLocal: isNotProjectCheckoutRegistrationCandidate(project, localProjectNames),
        missingCheckoutMessage: missingCheckoutMessage({ name, space: spaceName, path }),
      }
    })
  return {
    hostedProjectNames: hostedProjects
      .filter(({ retiredAt }) => !retiredAt)
      .map(({ name }) => name),
    candidates,
  }
}

/** Put a fresh clone on the project's declared landing branch, or refuse naming both. */
export function switchCloneToLandingBranch(path: string, branch: string): void {
  const current = gitValue(path, ['symbolic-ref', '--short', 'HEAD'], 'the clone branch')
  if (current === branch) return
  const result = gitAt(path, ['switch', branch], { budget: 'git-ref-move' })
  if (result.code === 0 && !result.timedOut) return
  const detail = result.stderr.trim()
  if (result.timedOut || !detail) {
    throw new Error(
      renderRefusal(
        refusal(
          'project.clone-landing-branch-unreadable',
          `git could not be read at ${path} to switch to landing branch ${branch}${result.timedOut ? ' (git switch timed out)' : ` (git exited ${result.code} without an error line)`}`,
          { kind: 'edit', text: `check the clone with git -C ${path} branch --all` },
        ),
      ),
    )
  }
  throw new Error(
    renderRefusal(
      refusal(
        'project.clone-landing-branch-missing',
        `landing branch ${branch} is not in the clone at ${path}: ${detail}`,
        {
          kind: 'edit',
          text: `push ${branch} to the repository, or correct the project's trunk with \`${PLATFORM_SLUG} project set <name> --settings '{"trunk":"<branch>"}'\` from a machine that holds the project, then retry setup here`,
        },
      ),
    ),
  )
}

/** The branch a fresh clone must sit on: the declared trunk, else the hosted landing branch. */
export function clonedLandingBranch(project: RecordProject): string | null {
  return declaredTrunk(project.settings ?? {}) ?? project.landingBranch
}

/** Register one newly cloned checkout through the hosted adoption write path. */
export async function registerClonedHostedProject(name: string, path: string): Promise<unknown> {
  const pinned = readHostedConfigIdentity()
  if (!pinned) throw new Error('hosted project registration requires an initialized machine')
  const { hostedProjects } = await hostedProjectContext(pinned)
  const project = hostedProjects.find(
    (candidate) => candidate.name === name && !candidate.retiredAt,
  )
  if (!project) throw new Error(`hosted project ${name} is not active in the pinned space`)
  const landing = clonedLandingBranch(project)
  if (landing) switchCloneToLandingBranch(path, landing)
  return addProject(hostedProjectAddInput(project, path), requireRecordSpaceMembership)
}

export async function registerCheckedOutHostedProjects(
  dependencies: ProjectCheckoutAdoptionDependencies = projectCheckoutAdoptionDependencies,
): Promise<ProjectCheckoutAdoptionReport[]> {
  const pinned = dependencies.readPinnedIdentity()
  if (!pinned) {
    return [
      {
        status: 'missing',
        message: `projects checked out under ${dependencies.readCloneRoot()} are registered once this machine is initialized: ${credentialMachineTrustCommands({ space: '<slug>' }).init}`,
      },
    ]
  }
  const { hostedProjects, spaceName: slug } = await hostedProjectContext(pinned)
  const localProjects = [...projects(), ...projects({ retired: true })]
  const localProjectNames = new Set(localProjects.map((project) => project.name))
  const cloneRoot = dependencies.readCloneRoot()
  const candidates = new Map<string, { path: string; facts: ProjectCheckoutFacts }>()
  for (const project of hostedProjects) {
    if (isNotProjectCheckoutRegistrationCandidate(project, localProjectNames)) continue
    const path = join(cloneRoot, project.name)
    candidates.set(project.name, { path, facts: checkoutFacts(path) })
  }
  const outcomes = decideProjectCheckoutAdoptions({
    hostedProjects,
    localProjects,
    candidates,
  })
  const reports: ProjectCheckoutAdoptionReport[] = []
  for (const outcome of outcomes) {
    const { project, path } = outcome
    if (outcome.kind === 'missing') {
      reports.push({
        status: 'missing',
        message: missingCheckoutMessage({ name: project.name, space: slug, path }),
      })
      continue
    }
    if (outcome.kind === 'refuse') {
      reports.push({
        status: 'refused',
        message: `${project.name} at ${path} not registered: ${outcome.message}`,
      })
      continue
    }
    try {
      const { project: registered } = await addProject(
        hostedProjectAddInput(project, path),
        requireRecordSpaceMembership,
      )
      reports.push({
        status: 'registered',
        message: `registered ${project.name} at ${path} (trunk ${registered.settings.trunk}); undo: ${PLATFORM_SLUG} project remove ${project.name}`,
      })
    } catch (error) {
      reports.push({
        status: 'refused',
        message: `${project.name} at ${path} not registered: ${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }
  return reports
}

export async function reportCheckedOutHostedProjects(
  presentation: { log(value: string): void },
  retryCommand: string,
): Promise<void> {
  try {
    for (const report of await registerCheckedOutHostedProjects()) presentation.log(report.message)
  } catch (error) {
    presentation.log(
      `checked-out project registration failed: ${error instanceof Error ? error.message : String(error)}; run \`${retryCommand}\` again`,
    )
  }
}
