import { type ParsedLoopbackPreamble, parseRunLoopbackPreamble } from '../loopback/run-loopback.ts'

const ASK_PREAMBLE_KEY = 'bottega_ask_auth'

export function askAuthPreamble(token: string): string {
  return `${JSON.stringify({ [ASK_PREAMBLE_KEY]: { run_token: token } })}\n`
}

export function askLoopbackPreamble(line: Buffer): ParsedLoopbackPreamble<true> | null {
  const parsed = parseRunLoopbackPreamble(line, ASK_PREAMBLE_KEY, ['run_token'] as const)
  return parsed ? { runToken: parsed.run_token, context: true } : null
}
