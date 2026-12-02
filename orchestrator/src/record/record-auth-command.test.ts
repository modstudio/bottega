import { afterEach, beforeEach, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { ConfigClientError } from '../../../shared/config-client.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import {
  installRecordSessionRunner,
  memoryRecordSession,
} from '../../test/fixtures/record-session.ts'
import { db, withDatabaseForMigrationStep } from '../database/db.ts'
import { RecordApiRequestError } from './record-api-client.ts'
import {
  applySignedInMachineSettings,
  decideRecordPassword,
  machineSignInCommand,
  RECORD_PASSWORD_ENV,
  recordPassword,
  signInCommand,
  signUpCommand,
  verificationEmailAction,
  verifyEmailCommand,
} from './record-auth-command.ts'

const originalRecordPassword = process.env[RECORD_PASSWORD_ENV]

beforeEach(() => {
  delete process.env[RECORD_PASSWORD_ENV]
})

afterEach(() => {
  if (originalRecordPassword === undefined) delete process.env[RECORD_PASSWORD_ENV]
  else process.env[RECORD_PASSWORD_ENV] = originalRecordPassword
  installRecordApiClient(null)
  installRecordSessionRunner(null)
})

test.each([false, true])(
  'an environment password takes precedence when stdin TTY is %p',
  (isTTY) => {
    expect(decideRecordPassword('secret', isTTY)).toEqual({
      action: 'use-environment',
      password: 'secret',
    })
  },
)

test('an unset environment password without a TTY refuses with the non-interactive remedy', () => {
  expect(decideRecordPassword(undefined, false)).toEqual({
    action: 'refuse',
    message: `record password is required: stdin is not a terminal; set ${PLATFORM_SLUG.toUpperCase()}_RECORD_PASSWORD to supply it non-interactively`,
  })
})

test('an unset environment password with a TTY prompts', () => {
  expect(decideRecordPassword(undefined, true)).toEqual({ action: 'prompt' })
})

test('record password accepts a provided password independent of process stdin', async () => {
  await expect(recordPassword(async () => 'provided')).resolves.toBe('provided')
})

test('post-sign-in settings refusal preserves completion and prints its remedy', async () => {
  const output: string[] = []
  await applySignedInMachineSettings({ log: (line) => output.push(line) }, async () => [
    {
      target: 'settings fixture',
      outcome: 'refused',
      condition: 'no-settings-row',
      detail: 'no hosted settings row',
      changed: false,
    },
  ])
  expect(output).toEqual([
    'settings fixture: refused; no hosted settings row',
    `run \`${PLATFORM_SLUG} machine settings apply\``,
  ])
})

test('post-sign-in settings lock skip preserves completion and prints its remedy', async () => {
  const output: string[] = []
  await applySignedInMachineSettings({ log: (line) => output.push(line) }, async () => [
    {
      target: 'settings apply',
      outcome: 'skipped',
      detail: 'another settings apply holds the settings-apply lock',
      changed: false,
    },
  ])
  expect(output).toEqual([
    'settings apply already running; skipped',
    `run \`${PLATFORM_SLUG} machine settings apply\``,
  ])
})

test('post-sign-in settings error preserves completion and prints its remedy', async () => {
  const output: string[] = []
  await applySignedInMachineSettings({ log: (line) => output.push(line) }, async () => {
    throw new Error('hosted read unavailable')
  })
  expect(output).toEqual([
    'machine settings apply failed: hosted read unavailable',
    `run \`${PLATFORM_SLUG} machine settings apply\``,
  ])
})

const presentation = { log: () => {} }
const sessionResult = {
  token: 'fixture-token',
  user: { email: 'person@example.test' },
}

test('sign-up refuses before the API when the session-store probe fails', async () => {
  let apiCalls = 0
  await expect(
    signUpCommand('person@example.test', 'Person', async () => 'secret', presentation, {
      probeSessionStore: () => {
        throw new Error('session store unavailable')
      },
      signUp: async () => {
        apiCalls += 1
        return sessionResult
      },
      signIn: async () => sessionResult,
    }),
  ).rejects.toThrow('session store unavailable')
  expect(apiCalls).toBe(0)
})

test('sign-up applies machine settings once and survives an apply error', async () => {
  const output: string[] = []
  let settingsApplies = 0
  const session = memoryRecordSession()
  installRecordSessionRunner(session.runner)
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    whoami: async () => ({
      user: { id: 'user-a' },
      activeSpaceId: 'space-a',
      personalSpaceId: 'space-a',
      memberships: [{ space_id: 'space-a', slug: 'space-a', permission: 'write' as const }],
    }),
  })

  await signUpCommand(
    'person@example.test',
    'Person',
    async () => 'secret',
    { log: (line) => output.push(line) },
    {
      probeSessionStore: () => {},
      signUp: async () => ({
        token: 'fixture-token',
        user: { id: 'user-a', name: 'Person', email: 'person@example.test' },
      }),
      signIn: async () => sessionResult,
    },
    {
      applySettings: async () => {
        settingsApplies += 1
        throw new Error('hosted read unavailable')
      },
    },
  )

  expect(settingsApplies).toBe(1)
  expect(output).toContain('signed up person@example.test')
  expect(output).toContain('machine settings apply failed: hosted read unavailable')
  expect(output).toContain(`run \`${PLATFORM_SLUG} machine settings apply\``)
})

test('sign-in refuses before the API when the session-store probe fails', async () => {
  let apiCalls = 0
  await expect(
    signInCommand(
      'person@example.test',
      async () => 'secret',
      presentation,
      withDatabaseForMigrationStep,
      {
        probeSessionStore: () => {
          throw new Error('session store unavailable')
        },
        signUp: async () => sessionResult,
        signIn: async () => {
          apiCalls += 1
          return sessionResult
        },
      },
    ),
  ).rejects.toThrow('session store unavailable')
  expect(apiCalls).toBe(0)
})

test('machine sign-in gives the credential remedy for an authentication refusal', async () => {
  await expect(
    machineSignInCommand(presentation, {
      readKey: () => 'fixture-key',
      whoami: async () => {
        throw new ConfigClientError('response', '/v1/whoami', 401)
      },
    }),
  ).rejects.toThrow(
    `the stored machine credential was refused; run \`${PLATFORM_SLUG} record sign-in --email <email>\`, then re-approve this machine`,
  )
})

test('machine sign-in preserves a transport failure', async () => {
  const transportFailure = new ConfigClientError('unreachable', '/v1/whoami')
  await expect(
    machineSignInCommand(presentation, {
      readKey: () => 'fixture-key',
      whoami: async () => {
        throw transportFailure
      },
    }),
  ).rejects.toBe(transportFailure)
})

test('machine sign-in remembers the signed-in user and reports the machine', async () => {
  const output: string[] = []

  await machineSignInCommand(
    { log: (line) => output.push(line) },
    {
      readKey: () => 'fixture-key',
      whoami: async () => ({
        user: {
          id: '01990000-0000-7000-8000-000000000001',
          name: 'Machine Owner',
          email: 'owner@example.test',
        },
        machine: 'machine:fixture-machine',
        activeSpaceId: '01990000-0000-7000-8000-000000000002',
        personalSpaceId: '01990000-0000-7000-8000-000000000003',
        memberships: [],
      }),
    },
  )

  expect(output).toEqual(['signed in machine:fixture-machine'])
  expect(
    JSON.parse(
      db()
        .query<{ value: string }, [string]>('SELECT value FROM schema_meta WHERE key=?')
        .get('record_signed_in_user')!.value,
    ),
  ).toEqual({
    id: '01990000-0000-7000-8000-000000000001',
    name: 'Machine Owner',
    email: 'owner@example.test',
  })
})

test('machine sign-in without a stored credential refuses before whoami', async () => {
  let whoamiCalls = 0

  await expect(
    machineSignInCommand(presentation, {
      readKey: () => null,
      whoami: async () => {
        whoamiCalls += 1
        throw new Error('whoami must not be called')
      },
    }),
  ).rejects.toThrow(
    `no machine credential is stored; run \`${PLATFORM_SLUG} record sign-in --email <email>\`, then re-approve this machine`,
  )
  expect(whoamiCalls).toBe(0)
})

async function expectExistingAccountSignInRemedy(apiError: Error): Promise<void> {
  await expect(
    signUpCommand('person@example.test', 'Person', async () => 'secret', presentation, {
      probeSessionStore: () => {},
      signUp: async () => {
        throw apiError
      },
      signIn: async () => sessionResult,
    }),
  ).rejects.toThrow(`cleared by: ${PLATFORM_SLUG} record sign-in --email person@example.test`)
}

test('sign-up directs an existing account fact to sign in', async () => {
  await expectExistingAccountSignInRemedy(
    new RecordApiRequestError(
      'changed upstream message',
      'refused',
      422,
      'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL',
      true,
    ),
  )
})

test('verification email decision distinguishes verified and unverified users', () => {
  expect(verificationEmailAction({ email: 'verified@example.test', emailVerified: true })).toEqual({
    action: 'already-verified',
    email: 'verified@example.test',
  })
  expect(verificationEmailAction({ email: 'new@example.test', emailVerified: false })).toEqual({
    action: 'send',
    email: 'new@example.test',
  })
})

test('verify-email sends only for an unverified signed-in user', async () => {
  const output: string[] = []
  const sent: string[] = []
  await verifyEmailCommand(
    { log: (value) => output.push(value) },
    {
      identity: async () =>
        ({ user: { email: 'new@example.test', emailVerified: false } }) as never,
      send: async (email) => {
        sent.push(email)
        return { status: true }
      },
    },
  )
  expect(sent).toEqual(['new@example.test'])
  expect(output).toEqual(['verification mail sent to new@example.test'])
})

test('verify-email reports an already verified user without sending', async () => {
  const output: string[] = []
  let sends = 0
  await verifyEmailCommand(
    { log: (value) => output.push(value) },
    {
      identity: async () =>
        ({ user: { email: 'verified@example.test', emailVerified: true } }) as never,
      send: async () => {
        sends++
        return { status: true }
      },
    },
  )
  expect(sends).toBe(0)
  expect(output).toEqual(['verified@example.test is already verified'])
})
