export const CI_INSTALL_TIMEOUT_MS = 180_000

export async function awaitInstall(
  child: Pick<Bun.Subprocess, 'exited' | 'kill'>,
  timeoutMs: number | undefined,
): Promise<number> {
  if (timeoutMs === undefined) return child.exited
  let expired = false
  const timer = setTimeout(() => {
    expired = true
    child.kill('SIGKILL')
  }, timeoutMs)
  try {
    const code = await child.exited
    if (expired) throw new Error(`bun install exceeded its ${timeoutMs / 60_000} minute timeout`)
    return code
  } finally {
    clearTimeout(timer)
  }
}
