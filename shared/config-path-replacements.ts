/** Config-store paths that replace identities retained by legacy credential readers. */
const CONFIG_PATH_REPLACEMENTS: Readonly<Record<string, string>> = {
  'postgres/owner/url': 'postgres/owner/connection-url',
  'postgres/actor/url': 'postgres/actor/connection-url',
  'better-auth/secret-key': 'better-auth/encryption-key',
  'anthropic/oauth-token': 'claude-code/oauth/token',
  'adanim/mcp-token': 'adanim/mcp/token',
  'alephbeis/mcp-token': 'alephbeis/mcp/token',
  'starship/mcp-token': 'starship/mcp/token',
  'stopal/mcp-token': 'stopal/mcp/token',
}

/** Return the post-migration config path while leaving unrelated identities unchanged. */
export function replacementConfigPath(path: string): string {
  return CONFIG_PATH_REPLACEMENTS[path] ?? path
}

/** Return config paths retained only as inputs to the migration replacement table. */
export function retiredConfigPaths(): readonly string[] {
  return Object.keys(CONFIG_PATH_REPLACEMENTS)
}
