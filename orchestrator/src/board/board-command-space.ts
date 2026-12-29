// concern: typed board command ownership
import { requestedSpace } from '../../../shared/command-space.ts'
import {
  recordWriteSpace,
  requireRequestedRecordSpace,
} from '../../../shared/record-write-space.ts'
import { db } from '../database/db.ts'
import { declaredRecordSpace } from '../project/declared-record-space.ts'
import { projectAt, projectsIncludingRetired } from '../project/projects.ts'
import { RecordApiRequestError, recordApiClient } from '../record/record-api-client.ts'
import { listAllBoardClaims } from '../record/record-api-client-board-claims.ts'
import type { HostedBoardClaim, HostedBoardMessage } from '../record/record-board-contract.ts'
import { checkCommandProjectSpace, commandSpaceIdentity } from '../record/record-command-space.ts'
import {
  claimProject,
  listLocalClaimsInSpace,
  localBoardClaimProject,
} from './board-claim-service.ts'
import {
  localBoardMessageRootProject,
  resolveBoardClaimIdentifier,
  resolveBoardMessageIdentifier,
  resolveLocalBoardMessageIdentifier,
} from './board-message-identifier.ts'
import { boardMode } from './board-mode.ts'
import { claimResult } from './board-operation-results.ts'
import type { MessageRow } from './board-store.ts'

export type BoardCommandSpace = NonNullable<Awaited<ReturnType<typeof boardCommandSpace>>>
type Space = BoardCommandSpace
const unknownOwner = () =>
  new Error('could not establish the board item space; retry without --space')

function projectSpaces() {
  const registered = projectsIncludingRetired()
  return {
    registered,
    byId: new Map(registered.map((project) => [project.recordId, project.name])),
    declaredSpaces: Object.fromEntries(
      registered.map(({ name, settings }) => [name, declaredRecordSpace(settings)]),
    ),
  }
}

export async function boardCommandSpace() {
  const requested = requestedSpace()
  if (requested === undefined) return
  const identity = await commandSpaceIdentity()
  const selected = requireRequestedRecordSpace(requested, identity.memberships)
  const { registered, byId, declaredSpaces } = projectSpaces()
  function forProject(name: string | null) {
    if (name !== null && !Object.hasOwn(declaredSpaces, name)) return null
    const decision = recordWriteSpace(
      name === null ? { kind: 'personal' } : { kind: 'project', name },
      { ...identity, declaredSpaces },
    )
    return 'spaceId' in decision ? decision.spaceId : null
  }
  function forProjectId(id: string) {
    const name = byId.get(id)
    return name === undefined ? null : forProject(name)
  }
  function hostedOwner(root: HostedBoardMessage) {
    if (root.scopeProjectIds.length) {
      return root.scopeProjectIds.map(forProjectId)
    }
    const authorProject = root.origin.projectId
    if (authorProject === undefined) return []
    const space =
      authorProject === null
        ? root.authorUserId === identity.userId
          ? identity.personalSpaceId
          : null
        : forProjectId(authorProject)
    return space ? [space] : []
  }
  function localOwner(root: MessageRow) {
    const space = forProject(root.author_project)
    return space === null ? [] : [space]
  }
  return {
    ...selected,
    hostedOwner,
    localOwner,
    forProject,
    forProjectId,
    includesPersonal: identity.personalSpaceId === selected.spaceId,
    projects: registered.filter(({ name }) => forProject(name) === selected.spaceId),
    registered: registered.filter(({ name }) => forProject(name) !== null),
    check(owners: readonly (string | null)[]) {
      if (owners.includes(selected.spaceId)) return
      if (!owners[0] || owners.includes(null)) throw unknownOwner()
      requireRequestedRecordSpace(requested!, identity.memberships, {
        kind: 'space',
        value: owners[0],
      })
    },
  }
}

function boardSpaceFilter(space: Space, classify: (id: string) => (string | null)[]) {
  let unknown = 0
  return {
    includes(id: string, reportUnknown = true) {
      const owners = classify(id)
      if (reportUnknown && owners.every((owner) => owner === null)) unknown++
      return owners.includes(space.spaceId)
    },
    report() {
      if (unknown) console.error(`omitted ${unknown} board messages with unknown space`)
    },
  }
}

export function hostedBoardSpaceFilter(rows: HostedBoardMessage[], space: Space) {
  const byId = new Map(rows.map((row) => [row.id, row]))
  return boardSpaceFilter(space, (id) => {
    const row = byId.get(id)
    if (!row) return []
    if (row.threadRootId === null) return space.hostedOwner(row)
    const root = byId.get(row.threadRootId)
    return root ? space.hostedOwner(root) : row.scopeProjectIds.map(space.forProjectId)
  })
}

export function localBoardSpaceFilter(rows: MessageRow[], space: Space) {
  const byId = new Map(rows.map((row) => [row.record_id, row]))
  return boardSpaceFilter(space, (id) => {
    const row = byId.get(id)
    if (!row) return []
    const root = row.thread_root_record_id === null ? row : byId.get(row.thread_root_record_id)
    return root ? space.localOwner(root) : []
  })
}

export function canQueueBoardReceipt(error: unknown) {
  return (
    requestedSpace() === undefined &&
    error instanceof RecordApiRequestError &&
    (error.kind === 'unreachable' || error.kind === 'server')
  )
}

export async function checkBoardPostingProjectSpace() {
  if (requestedSpace() === undefined) return
  const project = projectAt(process.cwd())
  if (project) await checkCommandProjectSpace(project)
  else {
    const space = await boardCommandSpace()
    const personal = space?.forProject(null)
    space?.check(personal ? [personal] : [])
  }
}

export async function checkBoardMessageCommandSpace(ids: readonly string[], localOnly = false) {
  const space = await boardCommandSpace()
  if (!space) return
  const database = db()
  for (const id of ids) {
    const { source, recordId } = localOnly
      ? { source: 'local', recordId: resolveLocalBoardMessageIdentifier(database, id) }
      : resolveBoardMessageIdentifier(database, id, process.env)
    if (source === 'hosted') {
      const thread = await recordApiClient().getBoardThread(recordId)
      space.check(space.hostedOwner(thread.root))
    } else {
      const project = localBoardMessageRootProject(database, recordId)
      const owner = project === undefined ? null : space.forProject(project)
      space.check(owner ? [owner] : [])
    }
  }
}

export async function checkBoardClaimProjectSpace(project?: string) {
  if (requestedSpace() === undefined) return
  if (project) await checkCommandProjectSpace(project)
  else await checkCommandProjectSpace(claimProject(undefined))
}

export async function checkBoardClaimCommandSpace(id: string) {
  const space = await boardCommandSpace()
  if (!space) return
  const database = db()
  const { source, recordId } = resolveBoardClaimIdentifier(database, id, process.env)
  if (source === 'local') {
    const projectId = localBoardClaimProject(recordId, process.env, database)
    const owner =
      projectId === null ? space.forProject(null) : projectId ? space.forProjectId(projectId) : null
    space.check(owner ? [owner] : [])
    return
  }
  const project = await hostedBoardClaimProject(recordId, space.registered)
  space.check([project === null ? null : space.forProject(project)])
}

async function hostedBoardClaimProject(
  recordId: string,
  projects: Space['registered'],
): Promise<string | null> {
  const signal = AbortSignal.timeout(15_000)
  const client = recordApiClient()
  for (const project of projects) {
    let after: string | undefined
    do {
      const page = await client.listBoardClaims(project.name, project.recordId, { after, signal })
      if (page.claims.some((row) => row.id === recordId)) return project.name
      after = page.nextCursor ?? undefined
    } while (after)
  }
  return null
}

export async function typedBoardClaimList(project: string | undefined, all: boolean) {
  if (requestedSpace() === undefined) return
  if (project) await checkCommandProjectSpace(project)
  const space = (await boardCommandSpace())!
  const selected = space.projects.filter(({ name }) => project === undefined || project === name)
  if (boardMode('shared', process.env) === 'local') {
    const claims = listLocalClaimsInSpace(
      selected.map(({ recordId }) => recordId),
      project === undefined && space.includesPersonal,
      all,
    )
    return { claims: claims.map(claimResult) }
  }
  const hosted: HostedBoardClaim[] = []
  const client = recordApiClient()
  const signal = AbortSignal.timeout(15_000)
  for (const { name, recordId } of selected) {
    hosted.push(...(await listAllBoardClaims(client, name, recordId, { openOnly: !all, signal })))
  }
  return { claims: (all ? hosted : hosted.filter((claim) => claim.live)).map(claimResult) }
}
