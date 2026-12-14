// concern: run-tree
/** Owns the canonical choice of a run's worktree, falling back to its recorded cwd. */

/** For alias `r`, yields `COALESCE(r.worktree,r.cwd)`. */
export function runTreeSql(alias: string): string {
  return `COALESCE(${alias}.worktree,${alias}.cwd)`
}

export function runTree(row: { worktree?: string | null; cwd?: string | null }): string | null {
  return row.worktree ?? row.cwd ?? null
}
