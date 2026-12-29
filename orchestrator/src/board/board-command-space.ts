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
      const spaces = root.scopeProjectIds.map(forProjectId)
      return spaces.every((space): space is string => space !== null) ? spaces : []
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
  function claimOwner(claim: HostedBoardClaim) {
    const space =
      claim.projectId === undefined
        ? null
        : claim.projectId === null
          ? identity.personalSpaceId
          : forProjectId(claim.projectId)
    return space === null ? [] : [space]
  }
  return {
    ...selected,
    hostedOwner,
    localOwner,
    claimOwner,
    forProject,
    forProjectId,
    includesPersonal: identity.personalSpaceId === selected.spaceId,
    projects: registered.filter(({ name }) => forProject(name) === selected.spaceId),
    registered: registered.filter(({ name }) => forProject(name) !== null),
    check(owners: readonly string[]) {
      if (owners.includes(selected.spaceId)) return
      if (!owners[0]) throw unknownOwner()
      requireRequestedRecordSpace(requested!, identity.memberships, {
        kind: 'space',
        value: owners[0],
      })
    },
  }
}

function rowsInSpace<T>(rows: T[], space: Space, classify: (row: T) => string[], noun: string) {
  let unknown = 0
  const matching = rows.filter((row) => {
    const owners = classify(row)
    if (!owners.length) unknown++
    return owners.includes(space.spaceId)
  })
  if (unknown) console.error(`omitted ${unknown} board ${noun} with unknown space`)
  return matching
}

export function boardHostedRowsInSpace(rows: HostedBoardMessage[], space: Space) {
  const roots = new Map(
    rows.filter(({ threadRootId }) => threadRootId === null).map((row) => [row.id, row]),
  )
  return rowsInSpace(
    rows,
    space,
    (row) => {
      const root = row.threadRootId === null ? row : roots.get(row.threadRootId)
      return root ? space.hostedOwner(root) : []
    },
    'messages',
  )
}

export function boardLocalRowsInSpace(rows: MessageRow[], space: Space) {
  const roots = new Map(
    rows
      .filter(({ thread_root_record_id }) => thread_root_record_id === null)
      .map((row) => [row.record_id, row]),
  )
  return rowsInSpace(
    rows,
    space,
    (row) => {
      const root = row.thread_root_record_id === null ? row : roots.get(row.thread_root_record_id)
      return root ? space.localOwner(root) : []
    },
    'messages',
  )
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
  const signal = AbortSignal.timeout(15_000)
  const client = recordApiClient()
  for (const project of space.registered) {
    let after: string | undefined
    do {
      const page = await client.listBoardClaims(project.name, project.recordId, { after, signal })
      const claim = page.claims.find((row) => row.id === recordId)
      if (claim) {
        space.check(space.claimOwner(claim))
        return
      }
      after = page.nextCursor ?? undefined
    } while (after)
  }
  throw unknownOwner()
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
  const claims = rowsInSpace(
    hosted.filter((claim) => all || claim.live),
    space,
    space.claimOwner,
    'claims',
  )
  return { claims: claims.map(claimResult) }
}
