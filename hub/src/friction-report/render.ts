import { type FrictionReport, frictionCalendar } from './report.ts'

function table(rows: string[][]) {
  const widths = rows[0]!.map((_, index) =>
    rows.reduce((width, row) => Math.max(width, row[index]!.length), 0),
  )
  return rows
    .map((row) =>
      row
        .map((value, index) => value.padEnd(widths[index]!))
        .join('  ')
        .trimEnd(),
    )
    .join('\n')
}

type Group = FrictionReport['measures'][number]
type Cell = Group['rows'][number]['cells'][number]

function cellText(cell: Cell, measure: Group['measure']) {
  if ('reason' in cell) return cell.reason
  const rate = cell.rate === null ? 'n/a' : `${(cell.rate * 100).toFixed(1)}%`
  if (measure === 'override')
    return `${cell.incidents} (${cell.raw} raw, ${cell.unattributed} without session) / ${cell.work} (${rate})`
  if (measure === 'stuck')
    return `${cell.incidents} (${cell.unattributed} without task) / ${cell.work} (${rate})`
  return `${cell.incidents} / ${cell.work} (${rate})`
}

function measureTable(report: FrictionReport, group: Group) {
  const machines = new Map(report.machines.map((machine) => [machine.id, machine.name]))
  const heading = [
    group.label,
    ...report.weeks.map(({ start, partial }) => (partial ? `${start} (partial)` : start)),
  ]
  const rows = group.rows.map(({ scope, label, space, partial, cells }) => {
    let title = 'Total'
    if (scope === 'project') title = `Project ${space?.slug}/${label ?? 'no project'}`
    if (scope === 'machine') title = `Machine ${machines.get(label ?? '') ?? label}`
    return [
      partial ? `${title} (partial)` : title,
      ...cells.map((cell) => cellText(cell, group.measure)),
    ]
  })
  const lines = [`${group.label} per ${group.denominator}`, table([heading, ...rows])]
  if (group.note) lines.push(group.note)
  if (group.measure === 'override') lines.push('Split rows can add up to more than the total.')
  return lines.join('\n')
}

export function renderFriction(report: FrictionReport) {
  const title = `Weekly friction (${frictionCalendar.timeZone})${report.project ? ` for ${report.project}` : ''}`
  const failures = report.failures.map(({ slug, error }) => `Space ${slug} unavailable. ${error}`)
  const machines = report.machines.map(
    ({ id, name, latest_run }) => `${name} (${id})  ${latest_run ?? 'unavailable'}`,
  )
  return [
    title,
    ...failures,
    ...report.measures.map((group) => measureTable(report, group)),
    [
      report.machinesPartial ? 'Latest run by machine (partial)' : 'Latest run by machine',
      ...machines,
    ].join('\n'),
  ].join('\n\n')
}
