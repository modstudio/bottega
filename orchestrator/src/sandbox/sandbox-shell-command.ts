/** Quote shell words. sandbox.ts uses this exact form to agree with sandbox-runtime's own quoting. */
export function shellCommand(argv: readonly string[]): string {
  return argv
    .map((arg) => {
      if (arg === '') return "''"
      if (/^[A-Za-z0-9_./:@+,-][A-Za-z0-9_./:=@+,-]*$/.test(arg)) return arg
      return `'${arg.replaceAll("'", `'"'"'`)}'`
    })
    .join(' ')
}
