import { readEnvironment } from './env-values.ts'

if (import.meta.main) {
  const [command, separator, ...argv] = process.argv.slice(2)
  if (command !== 'run' || separator !== '--' || argv.length === 0) {
    throw new Error('working form: bun shared/env-source.ts run -- <argv...>')
  }
  const child = Bun.spawn(argv, {
    env: readEnvironment(process.env),
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  })
  process.exit(await child.exited)
}
