import { variant } from '@bottega/hub-ui/text/variant'

export const taskStateStyles = variant({
  slots: {
    root: 'doc-measure mt-10 flex flex-col gap-8',
    heading: 'font-serif text-heading text-text-primary',
    list: 'mt-3 flex flex-col divide-y divide-border-default border-border-default border-y',
    item: 'grid grid-cols-[6rem_minmax(0,1fr)] gap-x-3 py-3 text-body text-text-secondary',
    meta: 'flex flex-col gap-0.5 font-mono text-text-muted text-label',
    who: 'text-text-primary',
    section: 'scroll-mt-14',
    working: 'scroll-mt-14 border border-border-strong border-dashed bg-surface-sunken px-4 py-4',
    note: 'mt-1 text-ui text-text-muted',
    failed: 'doc-measure mt-8 text-ui text-text-muted',
  },
})
