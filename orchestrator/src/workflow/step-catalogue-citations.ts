// concern: workflows
/** Refuses a step body that names a repository file. Must not read the catalogue store. */

const REPOSITORY_FILE_PATH =
  /(?<![A-Za-z0-9_./:{-])((?:\.\/)?(?:\.?[A-Za-z0-9_-]+\/)+[A-Za-z0-9_.-]+\.(?:ts|tsx|js|mjs|cjs|md|json|jsonc|sql|py|php|yml|yaml|toml|sh))(?=$|[^A-Za-z0-9_/}-])/g

export function validateRepositoryFileCitations(
  item: Record<string, unknown>,
  errors: string[],
): void {
  if (typeof item.body !== 'string') return
  const slug = String(item.slug ?? '')
  for (const match of item.body.matchAll(REPOSITORY_FILE_PATH)) {
    const path = match[1]!
    errors.push(
      `step "${slug}" body cites repository file ${path}; a step is served to every project, so name the file through a project fact or the project's canon instead`,
    )
  }
}
