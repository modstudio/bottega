import { expect, test } from 'bun:test'
import type { SQL } from 'bun'
import { fakePostgres } from '../../test/fixtures/record-sync-postgres.ts'
import {
  resolveHostedMachineName,
  retireHostedMachine,
  upsertHostedMachine,
} from './machine-name-record.ts'

const USER_ID = '01990000-0000-7000-8000-000000000001'
const MACHINE_ID = '01990000-0000-7000-8000-000000000002'
const PERSONAL_SPACE_ID = '01990000-0000-7000-8000-000000000003'
const SPACE_A = '01990000-0000-7000-8000-000000000004'
const SPACE_B = '01990000-0000-7000-8000-000000000005'

test('machine names are claimed once in every distinct sync destination space', async () => {
  const remote = fakePostgres()

  await upsertHostedMachine(
    remote.sql,
    '2026-11-10T12:00:00.000Z',
    { id: MACHINE_ID, shortName: 'fixture', displayName: 'Fixture' },
    { userId: USER_ID, spaceId: PERSONAL_SPACE_ID },
    [SPACE_A, SPACE_B, SPACE_A],
  )

  expect(remote.boundSpaceIds).toEqual([PERSONAL_SPACE_ID, SPACE_A, SPACE_B])
})

test('an empty sync destination set updates the user-owned machine without making a claim', async () => {
  const remote = fakePostgres()

  await upsertHostedMachine(
    remote.sql,
    '2026-11-10T12:00:00.000Z',
    { id: MACHINE_ID, shortName: 'fixture', displayName: 'Fixture' },
    { userId: USER_ID, spaceId: PERSONAL_SPACE_ID },
    [],
  )

  expect(remote.transactionSpaceIds).toEqual([PERSONAL_SPACE_ID])
  expect(remote.statements.filter((statement) => statement.includes('machine_name_claim'))).toEqual(
    [],
  )
})

const readOnlySpace = '01990000-0000-7000-8000-000000000006'
const otherMachine = '01990000-0000-7000-8000-000000000007'
const lookupIdentity = {
  user: { id: USER_ID, email: 'operator@example.test' },
  activeSpaceId: SPACE_A,
  personalSpaceId: PERSONAL_SPACE_ID,
  memberships: [SPACE_A, SPACE_B, readOnlySpace].map((spaceId) => ({
    space_id: spaceId,
    name: 'Fixture',
    slug: 'fixture',
    role: 'member',
    permission: spaceId === readOnlySpace ? 'read' : 'write',
  })),
}

type MachineRow = { id: string; short_name: string | null; retired_at: string | null }
function lookupSql(matches: Record<string, MachineRow>, aliases: Record<string, string[]> = {}) {
  let boundSpace: unknown
  const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.join('?')
    if (query.includes("set_config('app.user_id'")) {
      expect(values[0]).toBe(USER_ID)
      return []
    }
    if (query.includes("set_config('app.space_id'")) {
      boundSpace = values[0]
      return []
    }
    if (query.includes('JOIN machine_name_claim')) {
      expect(query).toContain('WHERE m.user_id=?::uuid AND c.space_id=?::uuid')
      expect(values).toEqual([USER_ID, boundSpace, 'former-box'])
      const machine = matches[String(boundSpace)]
      return machine ? [machine] : []
    }
    expect(query).toContain('FROM machine_name_claim')
    expect(values).toEqual([boundSpace, MACHINE_ID, 100])
    return (aliases[String(boundSpace)] ?? []).map((shortName) => ({ short_name: shortName }))
  }) as unknown as SQL
  sql.begin = ((run: (tx: SQL) => Promise<unknown>) => run(sql)) as typeof sql.begin
  return sql
}

test('a scoped lookup deduplicates the same machine and claimed names across joined writable spaces', async () => {
  const machine = { id: MACHINE_ID, short_name: 'current-box', retired_at: null }
  const sql = lookupSql(
    {
      [SPACE_A]: machine,
      [SPACE_B]: machine,
      [readOnlySpace]: { ...machine, id: otherMachine },
    },
    {
      [SPACE_A]: ['current-box', 'former-box'],
      [SPACE_B]: ['former-box', 'older-box'],
    },
  )
  expect(
    await resolveHostedMachineName(
      {
        url: 'postgres://record.example.test/record',
        identity: lookupIdentity,
        shortName: 'former-box',
      },
      sql,
    ),
  ).toEqual({
    status: 'found',
    machineId: MACHINE_ID,
    shortName: 'current-box',
    claimedNames: ['current-box', 'former-box', 'older-box'],
  })
})

test('multiple machine IDs, retired claims and absence are separate outcomes', async () => {
  const machine = { id: MACHINE_ID, short_name: 'current-box', retired_at: null }
  const input = {
    url: 'postgres://record.example.test/record',
    identity: lookupIdentity,
    shortName: 'former-box',
  }
  const ambiguous = lookupSql({ [SPACE_A]: machine, [SPACE_B]: { ...machine, id: otherMachine } })
  expect(await resolveHostedMachineName(input, ambiguous)).toMatchObject({ status: 'ambiguous' })
  const mixed = lookupSql({
    [SPACE_A]: { ...machine, id: otherMachine, retired_at: '2026-12-01' },
    [SPACE_B]: machine,
  })
  expect(await resolveHostedMachineName(input, mixed)).toMatchObject({
    status: 'found',
    machineId: MACHINE_ID,
  })
  const retired = lookupSql({ [SPACE_A]: { ...machine, retired_at: '2026-12-01' } })
  expect(await resolveHostedMachineName(input, retired)).toMatchObject({ status: 'retired' })
  expect(await resolveHostedMachineName(input, lookupSql({}))).toEqual({ status: 'unknown' })
  const nameless = lookupSql({ [SPACE_A]: { ...machine, short_name: null } })
  expect(await resolveHostedMachineName(input, nameless)).toMatchObject({
    status: 'found',
    machineId: MACHINE_ID,
    shortName: 'former-box',
  })
})

test('retire by UUID updates only that owned machine and preserves the first retirement time', async () => {
  const updates: unknown[][] = []
  const tx = (strings: TemplateStringsArray, ...values: unknown[]) => {
    expect(strings.join('?')).toContain('retired_at=COALESCE(retired_at')
    updates.push(values)
    return [{ id: MACHINE_ID }]
  }
  const pg = { begin: (work: (sql: typeof tx) => unknown) => work(tx) } as unknown as SQL
  const input = {
    url: 'postgres://record.example.test/record',
    identity: lookupIdentity,
    machineId: MACHINE_ID,
  }
  expect(await retireHostedMachine(input, pg)).toBe(MACHINE_ID)
  expect(updates[0]?.slice(1)).toEqual([MACHINE_ID, lookupIdentity.user.id])
})
