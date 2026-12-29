import { afterAll, beforeAll, expect, test } from 'bun:test'
import { QueryClientProvider } from '@tanstack/react-query'
import type * as TestingLibrary from '@testing-library/react/pure'
import { createElement, type ReactNode } from 'react'
import { queryClient } from './client.ts'
import { useTaskState } from './use-task-state.ts'

const originalMode = process.env.VITE_HUB_MODE
let testing: typeof TestingLibrary
let registeredFetch: typeof globalThis.fetch
const requests: string[] = []

beforeAll(async () => {
  process.env.VITE_HUB_MODE = 'hosted'
  registeredFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request) => {
    requests.push(decodeURIComponent(input instanceof Request ? input.url : String(input)))
    return Response.json([{ result: { data: { items: [] } } }])
  }) as typeof globalThis.fetch
  window.fetch = globalThis.fetch
  testing = await import('@testing-library/react/pure')
})

afterAll(() => {
  testing.cleanup()
  queryClient.clear()
  globalThis.fetch = registeredFetch
  window.fetch = registeredFetch
  if (originalMode === undefined) delete process.env.VITE_HUB_MODE
  else process.env.VITE_HUB_MODE = originalMode
})

test('the hosted page asks the record for the space and key its address names', async () => {
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children)
  testing.renderHook(() => useTaskState('DEV-1', 'space-1:DEV-1'), { wrapper })

  await testing.waitFor(() => expect(requests.join('\n')).toContain('record.taskState'))
  expect(requests.join('\n')).toContain('{"key":"DEV-1","spaceId":"space-1"}')
  expect(requests.join('\n')).not.toContain('context.taskState')
})
