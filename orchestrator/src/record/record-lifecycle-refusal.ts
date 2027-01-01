// concern: lifecycle refusals
/** Defines the refusal bodies and statuses for the hosted route and local client. */

import { PLATFORM_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  LifecycleChangeRecord,
  LifecycleClaimWriteResult,
  LifecycleCloseResult,
  LifecycleResourceWriteResult,
} from '../../../shared/lifecycle-contract.ts'

const show = (selector: string) => `${PLATFORM_SLUG} change show ${selector}`
export const LIFECYCLE_CHANGE_NOT_FOUND = 'lifecycle change not found'
export const LIFECYCLE_LEASE_HELD = 'lifecycle_lease_held'

type RefusalStatus = 400 | 404 | 409 | 422
export type LifecycleRefusal = [{ error: string; code?: string; remedy?: string }, RefusalStatus]

function reply<Status extends RefusalStatus, Body extends LifecycleRefusal[0]>(
  status: Status,
  body: Body,
): [Body, Status] {
  return [body, status]
}
const invalid = <Status extends 400 | 422>(status: Status, error: string) =>
  reply(status, { error })

export const lifecycleInvalid = {
  flows: invalid(400, 'invalid lifecycle flow list query'),
  changes: invalid(400, 'invalid lifecycle change list query'),
  id: invalid(400, 'invalid lifecycle change id'),
  move: invalid(422, 'invalid lifecycle flow move body'),
  obligations: invalid(400, 'invalid lifecycle obligation list query'),
  stepTexts: invalid(400, 'invalid lifecycle step text list query'),
  attempts: invalid(400, 'invalid lifecycle attempt list query'),
  resources: invalid(400, 'invalid lifecycle resource list query'),
  claims: invalid(400, 'invalid lifecycle claim list query'),
  projectId: invalid(400, 'projectId is required and must be a UUID'),
  since: invalid(400, 'since is required and must be an ISO timestamp no more than 90 days ago'),
  lease: invalid(422, 'invalid lease body'),
  attempt: invalid(422, 'invalid lifecycle attempt body'),
  resourceIntent: invalid(422, 'invalid lifecycle resource intent body'),
  resourceObservation: invalid(422, 'invalid lifecycle resource observation body'),
  claimTake: invalid(422, 'invalid lifecycle claim body'),
  claimClear: invalid(422, 'invalid lifecycle claim clear body'),
  openFlow: invalid(422, 'invalid lifecycle flow body'),
  assignment: invalid(422, 'invalid lifecycle flow assignment body'),
  current: invalid(422, 'invalid lifecycle current flow body'),
  openChange: invalid(422, 'invalid lifecycle change body'),
  close: invalid(422, 'invalid lifecycle close body'),
  childName: reply(422, {
    error: 'a child lifecycle resource intent requires a non-empty name',
    remedy: `supply the child name and retry ${PLATFORM_SLUG} change reconcile`,
  }),
}

const resourceErrors = {
  'not-found': 'lifecycle resource is not visible in this space',
  'wrong-machine': 'lifecycle resource observation belongs to another machine',
  closed: 'lifecycle change is closed and cannot take a wanted resource',
  fenced: 'lifecycle resource write lost its lease',
  conflict: 'lifecycle resource identity conflicts with the recorded intent',
  'parent-missing': 'lifecycle resource parent does not belong to this change',
}

const closeErrors = {
  fenced: 'lifecycle close lost its lease',
  'different-outcome': 'lifecycle change already closed with a different outcome',
}

export const lifecycleRefusal = {
  notFound: reply(404, { error: LIFECYCLE_CHANGE_NOT_FOUND }),
  fenced: (change: LifecycleChangeRecord | null) =>
    reply(409, {
      error: 'lifecycle write lost its lease or requested a disallowed transition',
      code: 'lifecycle_write_fenced',
      remedy: show(change?.taskKey ?? change?.id ?? '<task-key>'),
    }),
  idempotencyKeyUsed: (changeId: string, holder: { stage: string; attempt: number }) =>
    reply(409, {
      code: 'lifecycle_idempotency_key_used',
      error: `lifecycle idempotency key is held by ${holder.stage} attempt ${holder.attempt}`,
      remedy: show(changeId),
    }),
  leaseHeld: (change: LifecycleChangeRecord | null) =>
    reply(409, {
      error: 'lifecycle lease is held by another session',
      code: LIFECYCLE_LEASE_HELD,
      ownerSession: change?.ownerSession ?? null,
      leaseUntil: change?.leaseUntil ?? null,
    }),
  resource(
    kind: Exclude<LifecycleResourceWriteResult, { kind: 'ok' }>['kind'],
    selector = '<task-key>',
  ) {
    return reply(kind === 'not-found' ? 404 : 409, {
      error: resourceErrors[kind],
      code: `lifecycle_resource_${kind.replace('-', '_')}`,
      remedy:
        kind === 'not-found'
          ? `resource is not visible in this space; re-read the owning change with ${PLATFORM_NAME} change show <task>`
          : show(selector),
    })
  },
  claim(result: Exclude<LifecycleClaimWriteResult, { kind: 'ok' }>) {
    const change = result.changeId ?? '<change id>'
    const reconcile = `${PLATFORM_SLUG} change reconcile ${change}`
    return reply(result.kind === 'not-found' ? 404 : 409, {
      error:
        result.kind === 'not-found'
          ? 'lifecycle claim or resource is not visible in this space'
          : 'lifecycle claim belongs to another machine',
      code: `lifecycle_claim_${result.kind.replace('-', '_')}`,
      remedy: result.kind === 'wrong-machine' ? `run ${reconcile} on ${result.machine}` : reconcile,
    })
  },
  taskRequired: (id: string) =>
    reply(409, {
      code: 'lifecycle_task_required',
      error: 'a task key is required after explore',
      remedy: show(id),
    }),
  taskHasFlow: (taskKey: string, number: number) =>
    reply(409, {
      code: 'lifecycle_task_has_flow',
      error: `the task already has open flow ${number}`,
      number,
      remedy: show(taskKey),
    }),
  taskHasCursor: (taskKey: string, number: number) =>
    reply(409, {
      code: 'lifecycle_task_has_cursor',
      error: `task ${taskKey} has open cursor ${number}`,
      number,
      remedy: `finish cursor ${number} with ${PLATFORM_SLUG} workflow next or abandon it`,
    }),
  flowConflict: (id: string) =>
    reply(409, {
      code: 'lifecycle_conflict',
      error: 'the flow is not eligible for this write with the supplied lease',
      remedy: show(id),
    }),
  close(result: Exclude<LifecycleCloseResult, { kind: 'ok' }>) {
    if (result.kind === 'not-found')
      return reply(404, {
        ...result,
        error: LIFECYCLE_CHANGE_NOT_FOUND,
        remedy: `${PLATFORM_SLUG} change list`,
      })
    const error =
      result.kind === 'resources-left'
        ? `lifecycle change still owns ${result.resources.join(', ')}`
        : closeErrors[result.kind]
    const command = result.kind === 'resources-left' ? 'reconcile' : 'show'
    return reply(409, {
      ...result,
      error,
      remedy: `${PLATFORM_SLUG} change ${command} ${result.taskKey}`,
    })
  },
}

export class LifecycleMoveRefusal extends Error {
  readonly response: LifecycleRefusal

  constructor(response: LifecycleRefusal) {
    super(response[0].error)
    this.response = response
  }
}

export const lifecycleMoveRefusal = {
  round: (error: string, remedy: string) =>
    reply(409, { code: 'lifecycle_round_refused', error, remedy }),
  stale: (id: string) =>
    reply(409, {
      code: 'lifecycle_step_stale',
      error: 'the lifecycle step or child does not match the recorded flow',
      remedy: `read the attempts again with ${show(id)} and use the current attempt or next free number`,
    }),
  open: (id: string) =>
    reply(409, {
      code: 'lifecycle_step_open',
      error: 'the flow already has an open step',
      remedy: show(id),
    }),
  notOpen: (id: string, missing: string) =>
    reply(409, {
      code: 'lifecycle_flow_not_open',
      error: `the lifecycle flow needs ${missing}`,
      remedy: show(id),
    }),
  childKey: (id: string, key: string) =>
    reply(409, {
      code: 'lifecycle_idempotency_key_used',
      error: `lifecycle idempotency key ${key} already holds different content`,
      remedy: show(id),
    }),
}
