import { isAbsolute, resolve } from 'node:path'

/** Whether a stdio launch resolves a relative executable beneath its launch cwd. */
export function isProjectRelativeStdioServer(server: {
  command?: string
  url?: string
}): boolean {
  if (server.url || !server.command) return false
  return server.command.includes('/') && !isAbsolute(server.command)
}

/** Resolve a project-local executable path while leaving PATH lookups and absolute paths alone. */
export function resolveProjectMcpCommand(command: string, cwd: string): string {
  return command.includes('/') && !isAbsolute(command) ? resolve(cwd, command) : command
}
