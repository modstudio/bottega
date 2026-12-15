// concern: loopback-connection
/** Shared classification for loopback endpoints and refused connections. */

export function isLoopbackUrl(url: string): boolean {
  const hostname = new URL(url).hostname
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

export function isConnectionRefused(error: unknown): boolean {
  const seen = new Set<unknown>()
  let current = error
  while (current && !seen.has(current)) {
    seen.add(current)
    if ((current as { code?: unknown }).code === 'ECONNREFUSED') return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}
