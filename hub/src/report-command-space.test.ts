import { expect, mock, spyOn, test } from 'bun:test'
import { Command } from 'commander'
import { commandSpaces, withRequestedSpace } from '../../shared/command-space.ts'
import { RECORD_SPACE_HEADER_NAME } from '../../shared/record-request-headers.ts'
import * as session from '../../shared/record-session.ts'
import * as register from './projects.ts'
import * as record from './record-client.ts'
import { registerReportCommands } from './report-cli.ts'
import * as reports from './report-client.ts'

const personal = 'declared-gamma-space'
const other = 'report-cli-other'
const personalId = '01990000-0000-7000-8000-000000310701'
const otherId = '01990000-0000-7000-8000-000000310702'
const subscriptionId = '01990000-0000-7000-8000-000000310703'
const schedule = ['--cadence', 'daily', '--hour', '9', '--zone', 'America/New_York']

async function invoke(args: string[], space?: string) {
  const program = new Command().exitOverride()
  registerReportCommands(program)
  await withRequestedSpace(space, () => program.parseAsync(['report', ...args], { from: 'user' }))
}

function stubReportRequests() {
  const whoami = mock(async () => ({
    user: { id: 'test' },
    activeSpaceId: otherId,
    personalSpaceId: personalId,
    memberships: [
      { space_id: personalId, slug: personal, permission: 'write' },
      { space_id: otherId, slug: other, permission: 'write' },
    ],
  }))
  const fetch = mock(async (_url: string, _init?: RequestInit) =>
    Response.json({ id: subscriptionId, subscriptions: [], deleted: true }),
  )
  const transport = { baseUrl: 'https://hub.example.test', token: 'fixture', fetch }
  const { createRecordClient } = record
  const {
    hostedCreateReportSubscription,
    hostedListReportSubscriptions,
    hostedUnsubscribeReportSubscription,
  } = reports
  const spies = [
    spyOn(console, 'log').mockImplementation(() => {}),
    spyOn(register, 'everyRegisteredProject').mockImplementation(register.projects),
    spyOn(session, 'readRecordSessionTokenAsync').mockResolvedValue('fixture'),
    spyOn(record, 'createRecordClient').mockImplementation((options) => ({
      ...createRecordClient(options),
      whoami,
    })),
    spyOn(reports, 'hostedCreateReportSubscription').mockImplementation((body, options) =>
      hostedCreateReportSubscription(body, { ...options, ...transport }),
    ),
    spyOn(reports, 'hostedListReportSubscriptions').mockImplementation((options) =>
      hostedListReportSubscriptions({ ...options, ...transport }),
    ),
    spyOn(reports, 'hostedUnsubscribeReportSubscription').mockImplementation((id, options) =>
      hostedUnsubscribeReportSubscription(id, { ...options, ...transport }),
    ),
  ]
  return {
    fetch,
    whoami,
    restore() {
      for (const spy of spies) spy.mockRestore()
    },
  }
}

const subscriptionsPath = '/v1/report-subscriptions'

test.each([
  {
    verb: 'subscribe',
    args: ['--scope', 'space', ...schedule],
    method: 'POST',
    path: subscriptionsPath,
  },
  { verb: 'subscriptions', args: ['--json'], method: 'GET', path: subscriptionsPath },
  {
    verb: 'unsubscribe',
    args: [subscriptionId],
    method: 'DELETE',
    path: `${subscriptionsPath}/${subscriptionId}`,
  },
] as const)('report $verb sends its request to the selected or personal space', async (row) => {
  const { verb, args, method, path } = row
  const requests = stubReportRequests()
  try {
    expect(commandSpaces[`report ${verb}`]).toBe('space')
    await invoke([verb, ...args], other)
    await invoke([verb, ...args])
    expect(requests.whoami).toHaveBeenCalledTimes(2)
    expect(
      requests.fetch.mock.calls.map(([url, init]) => ({
        path: new URL(url).pathname,
        method: init?.method,
        space: new Headers(init?.headers).get(RECORD_SPACE_HEADER_NAME),
      })),
    ).toEqual([
      { path, method, space: otherId },
      { path, method, space: personalId },
    ])
  } finally {
    requests.restore()
  }
})

test('report subscribe names the project space before sending a request', async () => {
  const requests = stubReportRequests()
  try {
    await expect(
      invoke(['subscribe', '--scope', 'project', '--project', 'gamma', ...schedule], other),
    ).rejects.toThrow(`retry with --space ${personal}`)
    expect(requests.fetch).not.toHaveBeenCalled()
  } finally {
    requests.restore()
  }
})

test('report subscriptions refuses a space outside the user memberships before sending a request', async () => {
  const requests = stubReportRequests()
  try {
    await expect(invoke(['subscriptions'], 'unjoined')).rejects.toThrow(
      'not a member of record space unjoined',
    )
    expect(requests.fetch).not.toHaveBeenCalled()
  } finally {
    requests.restore()
  }
})
