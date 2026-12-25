import { variant } from '@bottega/hub-ui/text/variant'

export const taskRailStyles = variant({
  slots: {
    rail: 'bg-surface-page',
    back: 'flex w-full cursor-pointer items-center gap-1.5 text-ui text-text-muted hover:text-text-primary',
    facts: 'grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2.5 text-ui',
    fact: 'contents',
    factLabel: 'text-text-muted',
    factValue: 'min-w-0 text-text-primary',
    contents: 'space-y-6',
    doc: 'flex min-w-0 items-center gap-1.5',
    docIcon: 'shrink-0',
    docTitle: 'truncate',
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
