// concern: validates that sandbox writable grants can be represented at launch time.

type PathExists = (path: string) => boolean

/** Granted writable roots that cannot be represented faithfully in a sandbox launch. */
export function missingWritableRoots(allowWrite: readonly string[], exists: PathExists): string[] {
  return allowWrite.filter((path) => !exists(path))
}
