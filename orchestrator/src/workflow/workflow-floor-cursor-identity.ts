// concern: workflow floor evidence identity
export type CursorIdentity = {
  project: string
  workflowKey: string
  workflowTaskRecordId?: string | null
  branch: string | null
  worktree: string | null
  session: string | null
  createdAt: string
  stepActivatedAt: string
  returnedAt?: string
}
