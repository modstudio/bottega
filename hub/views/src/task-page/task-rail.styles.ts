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
    docUpdated: 'ml-auto shrink-0 pl-2 text-text-muted',
    nothing: 'text-ui text-text-muted',
  },
})
