import { expect, test } from 'bun:test'
import { isLoopbackUrl } from './loopback-connection.ts'

test('classifies IPv6 loopback without accepting a non-loopback host', () => {
  expect(isLoopbackUrl('http://[::1]:8000/mcp')).toBe(true)
  expect(isLoopbackUrl('https://mcp.example.test')).toBe(false)
})
