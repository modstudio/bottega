import { variant } from '@bottega/hub-ui/text/variant'

export const taskNeighboursStyles = variant({
  slots: {
    listHead:
      'sticky top-0 z-10 flex h-12 items-center gap-1 border-border-default border-b bg-surface-page px-3',
    listTitle:
      'min-w-0 flex-1 truncate font-mono text-text-muted text-label uppercase tracking-[0.14em]',
    listBody: 'flex flex-col gap-3 px-3 py-3',
    neighbour: 'flex min-w-0 flex-col',
    neighbourKey: 'font-mono text-text-muted text-label',
    neighbourTitle: 'line-clamp-2',
    nothing: 'text-ui text-text-muted',
  },
})
