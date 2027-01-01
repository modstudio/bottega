import type { SQL } from 'bun'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { HOUSEKEEPING_RUN_JOBS } from '../../../shared/housekeeping-run-jobs.ts'
import { LIFECYCLE_OPEN_STEP_STATUSES_SQL } from '../../../shared/lifecycle-stages.ts'
import {
  type FrictionCount,
  type FrictionRequest,
  frictionCalendar,
  frictionWeeks,
} from './report.ts'

export const MAX_GROUPS = 10_000

export function frictionQueries(
  tx: SQL,
  spaceId: string,
  input: FrictionRequest,
): SQL.Query<FrictionCount[]>[] {
  const weeks = frictionWeeks(input)
  const first = weeks[0]!.start
  const current = weeks.at(-1)!.start
  const project = input.project ?? null
  const timeZone = frictionCalendar.timeZone
  const end = input.at
  const start = tx`(${first}::date::timestamp AT TIME ZONE ${timeZone}::text)`
  const run = tx`
    FROM run r LEFT JOIN project p ON p.id = r.project_id
    WHERE r.space_id = ${spaceId}::uuid AND NOT r.probe
      AND r.job <> ALL(${tx.array([...HOUSEKEEPING_RUN_JOBS], 'text')})
      AND r.started_at >= ${start} AND r.started_at < ${end}::timestamptz
      AND (${project}::text IS NULL OR p.name = ${project})`
  const stage = tx`
    FROM task_flow_stage s JOIN project p ON p.id = s.project_id
    WHERE s.space_id = ${spaceId}::uuid AND (${project}::text IS NULL OR p.name = ${project})`
  const flowFrom = tx`
    FROM lifecycle_change c JOIN project p ON p.id=c.project_id AND p.space_id=c.space_id
    JOIN workflow_version wv ON wv.id=c.workflow_version_id AND wv.space_id=c.space_id
    JOIN workflow w ON w.id=wv.workflow_id AND w.space_id=c.space_id
  `
  const flowScope = tx`
    WHERE c.space_id=${spaceId}::uuid AND (${project}::text IS NULL OR p.name=${project})`
  const flow = tx`
    ${flowFrom}
    JOIN LATERAL (
      SELECT status, updated_at FROM lifecycle_stage_attempt
      WHERE change_id=c.id AND space_id=c.space_id AND step IS NOT NULL
      ORDER BY created_at DESC,id DESC LIMIT 1
    ) latest ON true
    ${flowScope}`
  // Keep the CTEs and this suffix in the same file so the schema check can prepare each query.
  const grouped = tx`,
    weekly AS (
      SELECT *, date_trunc('week', at AT TIME ZONE ${timeZone}::text)::date AS week FROM events
    )
    SELECT measure, to_char(week, 'YYYY-MM-DD') AS week,
      CASE WHEN GROUPING(project) = 0 THEN 'project'
           WHEN GROUPING(machine) = 0 THEN 'machine' ELSE 'total' END AS scope,
      CASE WHEN GROUPING(project) = 0 THEN project
           WHEN GROUPING(machine) = 0 THEN machine::text END AS label,
      COUNT(*) FILTER (WHERE hit)::float8 AS raw,
      (COUNT(*) FILTER (WHERE hit AND incident IS NULL)
        + COUNT(DISTINCT incident) FILTER (WHERE hit))::float8 AS incidents,
      COUNT(*) FILTER (WHERE work)::float8 AS work,
      COUNT(*) FILTER (WHERE hit AND unattributed)::float8 AS unattributed
    FROM weekly CROSS JOIN measure_key
    GROUP BY measure, GROUPING SETS ((week), (week, project), (week, machine))
    HAVING measure <> 'notes' OR GROUPING(project, machine) = 3
    LIMIT ${MAX_GROUPS + 1}`
  const eventColumns = tx`(at, project, machine, hit, work, incident, unattributed)`
  return [
    tx`
      WITH measure_key(measure) AS (VALUES ('setup'::text)), events${eventColumns} AS (
      SELECT r.started_at AS at, p.name AS project, r.machine_id AS machine,
        r.turn IN (0, 1) AND (r.provisioning_outcome = 'failed'
          OR (r.failure_kind = 'harness' AND COALESCE(r.vendor_tokens, 0) = 0)) AS hit,
        true AS work, NULL::text[] AS incident, false AS unattributed
      ${run} AND r.job = 'implement') ${grouped}`,
    tx`
      WITH measure_key(measure) AS (VALUES ('override'::text)), events${eventColumns} AS (
      SELECT r.started_at AS at, p.name AS project, r.machine_id AS machine,
        false AS hit, true AS work, NULL::text[] AS incident, false AS unattributed
      ${run}
      UNION ALL
      SELECT o.at, p.name, o.machine_id, true, false,
        ARRAY[o.session_id, o.code, CASE WHEN o.session_id IS NULL THEN o.id::text END],
        o.session_id IS NULL
      FROM refusal_override o LEFT JOIN project p ON p.id = o.project_id
      WHERE o.space_id = ${spaceId}::uuid AND o.at >= ${start} AND o.at < ${end}::timestamptz
        AND (${project}::text IS NULL OR p.name = ${project})
        AND o.disposition IN ('false-positive', 'disproportionate')) ${grouped}`,
    tx`
      WITH measure_key(measure) AS (VALUES ('notes'::text)), events${eventColumns} AS (
      SELECT n.created_at AS at, NULL::text AS project, NULL::text AS machine,
        true AS hit, false AS work, NULL::text[], false
      FROM hub_note n
      WHERE n.space_id = ${spaceId}::uuid AND n.project_name = ${PLATFORM_SLUG}
        AND n.deleted_at IS NULL AND n.created_at >= ${start} AND n.created_at < ${end}::timestamptz
        AND (${project}::text IS NULL OR n.project_name = ${project})
      UNION ALL
      SELECT s.updated_at, NULL, s.last_advanced_machine_id::text, false, true, NULL::text[], false
      ${stage}
        AND s.workflow IN ('ship-task', 'fix-defect') AND s.state = 'done'
        AND s.updated_at >= ${start} AND s.updated_at < ${end}::timestamptz
      UNION ALL
      SELECT landed.updated_at, NULL, NULLIF(c.owner_machine, ''), false, true, NULL::text[], false
      ${flowFrom}
      JOIN LATERAL (
        SELECT updated_at FROM lifecycle_stage_attempt
        WHERE change_id=c.id AND space_id=c.space_id AND stage='land' AND status='done'
        ORDER BY updated_at,id LIMIT 1
      ) landed ON true
      ${flowScope} AND c.number IS NOT NULL
        AND landed.updated_at >= ${start} AND landed.updated_at < ${end}::timestamptz) ${grouped}`,
    tx`
      WITH measure_key(measure) AS (VALUES ('outside'::text)), events${eventColumns} AS (
      SELECT r.started_at AS at, p.name AS project, r.machine_id AS machine,
        r.cursor_record_id IS NULL AS hit, true AS work, NULL::text[] AS incident, false AS unattributed
      ${run} AND r.turn IN (0, 1)) ${grouped}`,
    tx`
      WITH measure_key(measure) AS (VALUES ('unlinked'::text)), events${eventColumns} AS (
      SELECT s.created_at AS at, p.name AS project, s.opened_machine_id::text AS machine,
        s.handed_off_from_record_id IS NULL AND EXISTS (
          SELECT 1 FROM task_flow_stage earlier
          WHERE earlier.space_id = s.space_id AND earlier.flow_record_id = s.flow_record_id
            AND (earlier.created_at, earlier.number) < (s.created_at, s.number)
        ) AS hit, true AS work, NULL::text[] AS incident, false AS unattributed
      ${stage} AND s.created_at >= ${start} AND s.created_at < ${end}::timestamptz
      UNION ALL
      SELECT c.created_at, p.name, NULLIF(c.owner_machine, ''),
        c.task_key IS NOT NULL AND (EXISTS (
          SELECT 1 FROM lifecycle_change earlier
          WHERE earlier.space_id = c.space_id AND earlier.project_id = c.project_id
            AND earlier.task_key = c.task_key AND earlier.number <> c.number
            AND (earlier.created_at, earlier.id) < (c.created_at, c.id)
        ) OR EXISTS (
          SELECT 1 FROM hub_task task
          JOIN task_flow legacy ON legacy.space_id=task.space_id AND legacy.task_id=task.id
          JOIN task_flow_stage earlier ON earlier.space_id=legacy.space_id AND earlier.flow_record_id=legacy.id
          WHERE task.space_id=c.space_id AND task.project_id=c.project_id AND task.key=c.task_key
            AND earlier.project_id=c.project_id AND earlier.created_at <= c.created_at
        )) AND NOT EXISTS (
          SELECT 1 FROM task_flow_stage converted
          WHERE (converted.space_id, converted.project_id, converted.number) = (c.space_id, c.project_id, c.number)
        ),
        true, NULL::text[], false
      ${flow}
        AND c.number IS NOT NULL AND c.created_at >= ${start} AND c.created_at < ${end}::timestamptz
        AND NOT EXISTS (
          SELECT 1 FROM lifecycle_change prior_round
          WHERE (prior_round.space_id, prior_round.project_id, prior_round.number) = (c.space_id, c.project_id, c.number)
            AND prior_round.attempt < c.attempt
        )) ${grouped}`,
    tx`
      WITH measure_key(measure) AS (VALUES ('stuck'::text)), events${eventColumns} AS (
      SELECT ${current}::date::timestamp AT TIME ZONE ${timeZone}::text AS at,
        p.name AS project, s.last_advanced_machine_id::text AS machine,
        s.updated_at <= ${end}::timestamptz - interval '72 hours' AND NOT EXISTS (
          SELECT 1 FROM hub_task child
          WHERE child.space_id = s.space_id AND child.parent_id = f.task_id
            AND child.deleted_at IS NULL AND child.status_category IN ('open', 'active', 'review')
        ) AS hit, true AS work, NULL::text[] AS incident, f.task_id IS NULL AS unattributed
      FROM task_flow_stage s JOIN task_flow f ON f.id = s.flow_record_id
      JOIN project p ON p.id = s.project_id
      WHERE s.space_id = ${spaceId}::uuid AND (${project}::text IS NULL OR p.name = ${project})
        AND s.state NOT IN ('done', 'abandoned') AND s.created_at < ${end}::timestamptz
      UNION ALL
      SELECT ${current}::date::timestamp AT TIME ZONE ${timeZone}::text AS at,
        p.name, NULLIF(c.owner_machine, ''),
        c.updated_at <= ${end}::timestamptz - interval '72 hours' AND NOT EXISTS (
          SELECT 1 FROM hub_task child
          WHERE child.space_id = c.space_id AND child.parent_id = task.id
            AND child.deleted_at IS NULL AND child.status_category IN ('open', 'active', 'review')
        ), true, NULL::text[], task.id IS NULL
      FROM (
        SELECT c.space_id, c.task_key, c.project_id, c.owner_machine, latest.updated_at
        ${flow} AND c.outcome IS NULL AND latest.status IN (${tx.unsafe(LIFECYCLE_OPEN_STEP_STATUSES_SQL)})
          AND c.created_at < ${end}::timestamptz
      ) c
      JOIN project p ON p.id=c.project_id
      LEFT JOIN hub_task task ON task.space_id=c.space_id AND task.project_id=c.project_id
        AND task.key=c.task_key AND task.deleted_at IS NULL) ${grouped}`,
  ]
}
