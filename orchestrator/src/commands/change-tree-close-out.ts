// concern: change-tree close-out command adapter

export async function changeTreeCloseOutCommand(
  id: string,
  nonBlocking: boolean,
  target: { log(value: string): void; setExitCode(code: number): void },
  json: boolean,
) {
  const [closeOut, lifecycle] = await Promise.all([
    import('../close/close-out-command.ts'),
    import('../lifecycle/reconciler-adapter.ts'),
  ])
  return closeOut.closeOutCommand(id, nonBlocking, target, json, lifecycle.releaseChangeTreeByPath)
}
