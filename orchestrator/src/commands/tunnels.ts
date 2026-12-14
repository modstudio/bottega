import type { Command } from 'commander'

export function register(program: Command): void {
  program
    .command('tunnels', { hidden: true })
    .command('serve-pac', { hidden: true })
    .allowExcessArguments(false)
    .action(async () => (await import('../setup/ssh-tunnel-pac.ts')).serveTunnelPac())
}
