import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Glob } from 'bun'
import { PLATFORM_SLUG } from '../shared/brand.ts'
import {
  CONTRACT_ORIGIN,
  CURRENT_CONTRACT_PATH,
  generateRecordClientContract,
  RELEASED_CONTRACT_DIRECTORY,
  type RecordClientContractEntry,
  recordClientContractApp,
  serializeRecordClientContract,
} from './record-client-contract.ts'

const urlKey = 'BOTTEGA_RECORD_API_URL'
const originalConsoleError = console.error
let previousUrl: string | undefined
let consoleErrorSpy: ReturnType<typeof spyOn>

beforeAll(() => {
  previousUrl = Reflect.get(process.env, urlKey) as string | undefined
  Reflect.set(process.env, urlKey, CONTRACT_ORIGIN)
  // The contract records idle fixture 500s whose API error handling would otherwise print traces.
  consoleErrorSpy = spyOn(console, 'error').mockImplementation((...args) => {
    const [error] = args
    if (error instanceof Error && error.message.includes('unused in this fixture')) return
    originalConsoleError(...args)
  })
})

afterAll(() => {
  consoleErrorSpy.mockRestore()
  if (previousUrl === undefined) Reflect.deleteProperty(process.env, urlKey)
  else Reflect.set(process.env, urlKey, previousUrl)
})

function routeRegistered(
  app: ReturnType<typeof recordClientContractApp>,
  entry: RecordClientContractEntry,
) {
  const matches = app.router.match(entry.method, entry.path) as unknown as [
    Array<[[unknown, { method: string; path: string }], unknown]>,
  ]
  return matches[0].some((match) => {
    const route = match[0][1]
    return route.method === entry.method || route.path === '/api/auth/*'
  })
}

async function replay(version: string, entries: RecordClientContractEntry[]): Promise<string[]> {
  const app = recordClientContractApp()
  const failures: string[] = []
  for (const entry of entries) {
    const label = `${version} ${entry.sample} ${entry.method} ${entry.path}`
    if (!routeRegistered(app, entry)) {
      failures.push(`${label}: route is no longer registered`)
      continue
    }
    const url = new URL(entry.path, 'https://record.example.test')
    for (const [name, value] of entry.query) url.searchParams.append(name, value)
    const headers = new Headers({ authorization: 'Bearer contract-token' })
    // A client derives a spaceId query and its space header from one destination, so replay sends them matching.
    const recordedSpaceId = entry.query.find(([name]) => name === 'spaceId')?.[1]
    if (entry.recordSpace) headers.set('x-record-space', recordedSpaceId ?? 'space-a')
    if (entry.body !== null) headers.set('content-type', 'application/json')
    const response = await app.request(
      new Request(url, {
        method: entry.method,
        headers,
        body: entry.body === null ? undefined : JSON.stringify(entry.body),
      }),
    )
    if (
      ([400, 405, 415, 422].includes(response.status) && response.status !== entry.status) ||
      (entry.status >= 200 &&
        entry.status < 300 &&
        (response.status < 200 || response.status >= 300))
    )
      failures.push(`${label}: recorded ${entry.status}, replayed ${response.status}`)
    await response.body?.cancel().catch(() => undefined)
  }
  return failures
}

test('the current record client contract is fresh', async () => {
  const generated = serializeRecordClientContract(
    await generateRecordClientContract(CONTRACT_ORIGIN),
  )
  expect(generated, 'run bun scripts/record-client-contract.ts --update').toBe(
    readFileSync(CURRENT_CONTRACT_PATH, 'utf8'),
  )
})

test('the contract app refuses a machine credential for a foreign space', async () => {
  const response = await recordClientContractApp().request('/v1/config/machine-credentials', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      machineId: 'AAAAAAAAAAAAAAAAAAAAAA',
      spaceId: '01990000-0000-7000-8000-000000000002',
    }),
  })

  expect([response.status, await response.json()]).toEqual([
    403,
    {
      error: 'machine credential space is not the active record space',
      remedy: `run \`${PLATFORM_SLUG} record space switch <slug>\` to select the credential space, then approve the machine again`,
    },
  ])
})

test('released record client contracts replay against the current server', async () => {
  const failures: string[] = []
  for await (const file of new Glob('*.json').scan(RELEASED_CONTRACT_DIRECTORY)) {
    const version = file.replace(/\.json$/, '')
    const entries = JSON.parse(
      readFileSync(resolve(RELEASED_CONTRACT_DIRECTORY, file), 'utf8'),
    ) as RecordClientContractEntry[]
    failures.push(...(await replay(version, entries)))
  }
  expect(failures).toEqual([])
})
