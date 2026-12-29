import { commandSpaces } from '../shared/command-space.ts'

export function parseSpaceFlags(
  argv: string[],
): { argv: string[]; requested?: string } | { refusal: string } {
  const stripped: string[] = []
  const leading: string[] = []
  const values: (string | undefined)[] = []
  let leadingEnd = 0
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    if (arg === '--') {
      stripped.push(...argv.slice(index))
      break
    }
    if (arg !== '--space' && !arg.startsWith('--space=')) {
      stripped.push(arg)
      continue
    }
    const start = index
    const value =
      arg === '--space'
        ? argv[index + 1]?.startsWith('-')
          ? undefined
          : argv[index + 1]
        : arg.slice('--space='.length)
    if (arg === '--space' && value) index++
    values.push(value)
    if (stripped.length === 0) {
      leading.push(...argv.slice(start, index + 1))
      leadingEnd = index + 1
    }
  }
  if (values.length === 0) return { argv }

  const path = Object.keys(commandSpaces)
    .filter((candidate) => candidate.split(' ').every((part, index) => stripped[index] === part))
    .sort((left, right) => right.length - left.length)[0]
  if (!path && leading.length === 0) return { argv }
  if (values.length > 1 && path)
    return { refusal: 'repeated --space; retry with one --space <slug|id>' }
  if (values.some((value) => !value || value.startsWith('-')) && (path || leading.length))
    return { refusal: '--space requires a value; retry with --space <slug|id>' }
  const declaration = path ? commandSpaces[path] : undefined
  if (declaration === 'none') return { refusal: `${path} uses no space; retry without --space` }
  const separator = stripped.indexOf('--')
  const options = separator < 0 ? stripped : stripped.slice(0, separator)
  if (
    path &&
    /^(workflow |review lens |doc port |record )/.test(path) &&
    options.some((option) => option === '--help' || option === '-h')
  )
    return { refusal: `${path} help uses no space; retry without --space` }
  if (path) return { argv: stripped, requested: values[0] }
  const rest = argv.slice(leadingEnd)
  const childSeparator = rest.indexOf('--')
  const position = childSeparator === -1 ? rest.length : childSeparator
  return { argv: [...rest.slice(0, position), ...leading, ...rest.slice(position)] }
}
