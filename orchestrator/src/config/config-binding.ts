// concern: mutually exclusive configuration bindings
export function validateConfigBinding(options: {
  project?: string
  space?: string
  account?: boolean
  shared?: boolean
  reach?: string
}): void {
  if ([options.project, options.space, options.account].filter(Boolean).length > 1)
    throw new Error('--project, --space, and --account are mutually exclusive')
  if (options.account && options.shared)
    throw new Error('--account and --shared are mutually exclusive')
  if (options.reach !== undefined && !options.account) throw new Error('--reach requires --account')
}
