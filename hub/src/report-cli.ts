import { type Command, Option } from 'commander'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { repeatable } from '../../shared/cli-repeat-guard.ts'
import { requireDatabase } from './db.ts'
import { renderFriction } from './friction-report/render.ts'
import { frictionRequest } from './friction-report/report.ts'
import { projects } from './projects.ts'
import { hubCommandSpace } from './record-command-space.ts'
import {
  hostedCreateReportSubscription,
  hostedListReportSubscriptions,
  hostedUnsubscribeReportSubscription,
  hostedWeeklyFriction,
} from './report-client.ts'
import { runReportDeliveryCommand } from './report-delivery-cli.ts'
import { pushReports } from './report-push.ts'

type ReportOptions = {
  cadence?: string
  day?: string
  dryRun?: boolean
  hour?: string
  json?: boolean
  member?: string[]
  project?: string
  recipient?: string
  scope?: string
  zone?: string
}

const repeat = (value: string, previous: string[] = []) => [...previous, value]
const open = () => requireDatabase()

async function reportPush(dryRun: boolean): Promise<void> {
  const result = await pushReports({ dryRun })
  console.log(JSON.stringify(result, null, 2))
  if (result.match === false) process.exitCode = 1
}

function subscriptionScope(
  row: Awaited<ReturnType<typeof hostedListReportSubscriptions>>['subscriptions'][number],
): string {
  if (row.scope_kind === 'project') return `project ${row.project_name}`
  if (row.scope_kind === 'members')
    return `members ${row.members.map((member) => member.user_id).join(',')}`
  if (row.scope_kind === 'projects')
    return `projects ${row.projects.map((project) => `${project.space_name}/${project.project_name}`).join(',')}`
  return 'space'
}

async function reportSpace() {
  const selection = await hubCommandSpace()
  return { selection, hosted: selection && { recordSpace: selection.spaceId } }
}

async function reportList(json: boolean): Promise<void> {
  const { subscriptions } = await hostedListReportSubscriptions((await reportSpace()).hosted)
  if (json) console.log(JSON.stringify(subscriptions))
  else if (!subscriptions.length) console.log('no report subscriptions')
  else
    for (const row of subscriptions) {
      const when =
        row.cadence === 'weekly'
          ? `weekly ${row.weekday} ${row.hour}:00 ${row.zone}`
          : `daily ${row.hour}:00 ${row.zone}`
      console.log(
        `${row.id}  ${subscriptionScope(row)}  ${when}  ` +
          `${row.recipients.map((recipient) => recipient.email).join(', ') || 'no recipients'}  ` +
          `${row.enabled ? 'enabled' : 'disabled'}`,
      )
    }
}

function subscribeScope(options: ReportOptions) {
  if (options.scope === 'space') return { kind: 'space' as const }
  if (options.scope === 'project') {
    const name = options.project ?? ''
    const project = projects().find((candidate) => candidate.name === name)
    if (!project) throw new Error(`project '${name}' is not registered`)
    return { kind: 'project' as const, project: name, projectId: project.record_id }
  }
  if (options.scope === 'members')
    return { kind: 'members' as const, userIds: options.member ?? [] }
  throw new Error(
    `usage: ${PLATFORM_SLUG} report subscribe --scope space|project|members [--project NAME] [--member USER_ID] --cadence daily|weekly --hour N [--day monday] --zone AREA/CITY [--recipient USER_ID]`,
  )
}

async function reportSubscribe(options: ReportOptions): Promise<void> {
  const scope = subscribeScope(options)
  const { selection, hosted } = await reportSpace()
  if (scope.kind === 'project') selection?.checkProject(scope.project)
  const hour = Number(options.hour)
  const row = await hostedCreateReportSubscription(
    {
      scope,
      cadence: options.cadence ?? '',
      hour: Number.isFinite(hour) ? hour : Number.NaN,
      weekday: options.day,
      zone: options.zone ?? '',
      recipientUserIds: options.recipient ? [options.recipient] : undefined,
    },
    hosted,
  )
  console.log(row.id)
}

export function registerReportCommands(program: Command): void {
  const report = program
    .command('report')
    .description('read friction and manage scheduled reports')
    .action(() => {
      open()
      throw new Error(
        `usage: ${PLATFORM_SLUG} report friction|subscribe|subscriptions|unsubscribe|push|send`,
      )
    })
  report
    .command('friction')
    .description('compare weekly agent friction across your hosted record spaces')
    .option('--weeks <n>', 'completed weeks to show (1–12), plus the current partial week', '4')
    .option('--project <name>', 'filter by hosted project name')
    .option('--json', 'write the weekly report as JSON')
    .addHelpText(
      'after',
      [
        '',
        'Use after a lifecycle change to compare counts and rates by week.',
        'Recorded overrides count whether or not they were spent.',
        `Requires a hosted record session. Run ${PLATFORM_SLUG} record sign-in --email <email> if needed.`,
        'A space that cannot be read makes the report partial and exits nonzero. Check the named space and retry.',
        `Example  ${PLATFORM_SLUG} report friction --weeks 6`,
      ].join('\n'),
    )
    .action(async (options: { weeks: string; project?: string; json?: boolean }) => {
      const input = frictionRequest.safeParse({ ...options, at: new Date().toISOString() })
      if (!input.success)
        throw new Error('Use --weeks between 1 and 12 and a nonempty --project name.')
      const result = await hostedWeeklyFriction(input.data)
      console.log(options.json ? JSON.stringify(result) : renderFriction(result))
      if (result.partial) process.exitCode = 1
    })
  report
    .command('subscribe')
    .description('create a scheduled report subscription')
    .option('--scope <space|project|person>', 'scope covered by the report')
    .option('--project <name>', 'project covered by a project report')
    .addOption(
      repeatable(
        new Option('--member <user-id>', 'member covered by a members report')
          .argParser(repeat)
          .default([]),
      ),
    )
    .option('--cadence <daily|weekly>', 'delivery cadence for the report')
    .option('--hour <N>', 'local hour when the report is due')
    .option('--day <monday>', 'weekday when a weekly report is due')
    .option('--zone <area/city>', 'time zone used to schedule delivery')
    .option('--recipient <user-id>', 'member who receives the report')
    .action(async (options: ReportOptions) => {
      open()
      await reportSubscribe(options)
    })
  report
    .command('subscriptions')
    .description('list report subscriptions')
    .option('--json', 'write the subscriptions as JSON')
    .action(async (options: ReportOptions) => {
      open()
      await reportList(Boolean(options.json))
    })
  report
    .command('unsubscribe <id>')
    .description('remove a report subscription')
    .action(async (id) => {
      open()
      const row = await hostedUnsubscribeReportSubscription(id, (await reportSpace()).hosted)
      console.log(`unsubscribed ${row.id}`)
    })
  report
    .command('send')
    .description('render and send every subscription whose period is due')
    .option('--dry-run', 'render due reports without sending them')
    .action(async (options: ReportOptions) => {
      open()
      await runReportDeliveryCommand({ dryRun: Boolean(options.dryRun) })
    })
  report
    .command('push')
    .description('migrate and verify send history')
    .option('--dry-run', 'compare send history without writing it')
    .action(async (options: ReportOptions) => {
      open()
      await reportPush(Boolean(options.dryRun))
    })
}
