// concern: pull-request pushed-tip admission
/** Applies canon publication and ordinary review admission to a pushed destination. */
import type { Database } from 'bun:sqlite'
import { BoundExceededError } from '../../../shared/call-budgets.ts'
import { refusal, renderRefusalLine } from '../../../shared/refusal.ts'
import { checkStoredCanonExactCopy } from '../canon/canon-exact-copy.ts'
import { db } from '../database/db.ts'
import { type Project, projectAt } from '../project/projects.ts'
import { CANON_MIRROR_JOB, canonMirrorPublicationBranch } from '../run/synthetic-lifecycle-job.ts'
import {
  admissionDecision,
  type EmptyAdmission,
  funnelRefusal,
  type PullRequestChange,
  resolvePullRequestChange,
  triageRefusal,
} from './pr-admission.ts'
import { decidePrePush, destinationBranch } from './pre-push-decision.ts'

function pendingIntent(database: Database, project: string, branch: string): boolean {
  return Boolean(
    database
      .query(
        'SELECT 1 FROM landing_triage_snapshot WHERE project_record_id=(SELECT record_id FROM project WHERE name=?) AND branch=? AND pr_number IS NULL LIMIT 1',
      )
      .get(project, branch),
  )
}

function recordedRunBranches(database: Database, project: Project) {
  const rows = database
    .query<
      {
        branch: string | null
        minted_branch: string | null
        job: string
        launch_key: string | null
      },
      [string]
    >(
      `SELECT branch,minted_branch,job,launch_key FROM run
        WHERE project_record_id=?`,
    )
    .all(project.recordId)
  const canonBranches = new Set(
    rows.map((row) => canonMirrorPublicationBranch(row.job, row.launch_key)),
  )
  canonBranches.add(
    canonMirrorPublicationBranch(CANON_MIRROR_JOB, project.settings.canonMirrorKey ?? null),
  )
  const recordedBranches = [
    ...new Set([
      ...rows.flatMap((row) => [row.branch, row.minted_branch]).filter(Boolean),
      ...[...canonBranches].filter(Boolean),
    ]),
  ] as string[]
  return { recordedBranches, canonBranches }
}

export type PushedTipCheck = {
  known: boolean
  complete: boolean
  infrastructureError: string | null
  refusal: string | null
  pendingIntent: boolean
  overrideId: string | null
}

export function emptyPrePushRefusal(
  change: PullRequestChange,
  admission: EmptyAdmission,
): PushedTipCheck {
  return {
    known: true,
    complete: false,
    infrastructureError: null,
    refusal: renderRefusalLine(
      refusal(
        'pull-request.push-head-empty',
        `refusing push of ${change.branch} at ${change.tip}: ${admission.condition}`,
        {
          kind: 'edit',
          text: `commit the change to ${change.branch} before pushing it`,
        },
      ),
    ),
    pendingIntent: false,
    overrideId: null,
  }
}

export async function checkPushedTip(
  cwd: string,
  sha: string,
  remoteRef: string,
): Promise<PushedTipCheck> {
  try {
    const database = db()
    const project = projectAt(cwd, database)
    if (!project) throw new Error(`project for ${cwd} is not registered`)
    const { recordedBranches, canonBranches } = recordedRunBranches(database, project)
    const branch = destinationBranch(remoteRef)
    const classification = decidePrePush({
      remoteRef,
      recordedBranches,
      triageComplete: null,
    })
    if (!classification.check || branch === null) {
      return {
        known: false,
        complete: true,
        infrastructureError: null,
        refusal: null,
        pendingIntent: false,
        overrideId: null,
      }
    }
    const copy = canonBranches.has(branch)
      ? await checkStoredCanonExactCopy({ project, cwd, branch, commit: sha }, database)
      : null
    if (copy?.exact)
      return {
        known: true,
        complete: true,
        infrastructureError: null,
        refusal: null,
        pendingIntent: false,
        overrideId: null,
      }
    const explain = (reason: string | null) =>
      reason && copy ? `${reason}\nCanon mirror exact-copy check: ${copy.reason}` : reason
    const change = resolvePullRequestChange(cwd, sha, database, undefined, branch)
    const checked = await admissionDecision(change, database, 'pre-push')
    if (checked.kind === 'empty') {
      const result = emptyPrePushRefusal(change, checked)
      return { ...result, refusal: explain(result.refusal) }
    }
    const decision = checked
    const policy = decidePrePush({
      remoteRef,
      recordedBranches,
      triageComplete: decision.complete,
    })
    return {
      known: true,
      complete: policy.admit,
      infrastructureError: null,
      refusal: explain(
        !policy.admit
          ? checked.triage.complete
            ? funnelRefusal(
                `review funnel requires ${checked.verdict.next.action}`,
                checked.verdict,
              )
            : triageRefusal(change, checked.triage)
          : null,
      ),
      pendingIntent: pendingIntent(database, project.name, branch),
      overrideId: decision.overrideId,
    }
  } catch (cause) {
    if (cause instanceof BoundExceededError) throw cause
    return {
      known: true,
      complete: true,
      infrastructureError: String((cause as Error)?.message ?? cause),
      refusal: null,
      pendingIntent: false,
      overrideId: null,
    }
  }
}
