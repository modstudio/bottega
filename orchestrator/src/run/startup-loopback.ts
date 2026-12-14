export type StartupOwnedLoopback = { close(): Promise<void> }

/** Release a startup-owned listener only when ownership did not transfer to the live run. */
export async function disposeStartupLoopback(
  loopback: StartupOwnedLoopback | null,
  startupComplete: boolean,
): Promise<void> {
  if (!startupComplete) await loopback?.close()
}
