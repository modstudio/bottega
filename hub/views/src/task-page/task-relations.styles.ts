import { variant } from '@bottega/hub-ui/text/variant'

export const taskRelationsStyles = variant({
  slots: {
    section: 'doc-measure mt-8 scroll-mt-14',
    head: 'mb-3 flex items-baseline justify-between gap-3',
    title: 'font-serif text-heading',
    summary: 'text-ui text-text-muted',
    key: 'font-mono hover:underline',
    failed: 'doc-measure mt-8 text-ui text-text-muted',
    line: 'flex min-w-0 items-center gap-2',
    dot: 'size-2 shrink-0 rounded-full border border-current',
    lineKey: 'shrink-0 font-mono',
    lineTitle: 'min-w-0 truncate',
  },
  variants: {
    status: {
      open: { dot: 'text-text-muted' },
      active: { dot: 'bg-accent-fill text-accent-fill' },
      review: { dot: 'bg-text-secondary text-text-secondary' },
      done: { dot: 'bg-current text-text-muted' },
      dropped: { dot: 'border-dashed text-text-muted' },
    },
  },
})
