import { variant } from '@bottega/hub-ui/text/variant'

export const taskHistoryStyles = variant({
  slots: {
    root: 'mt-14 border-border-default border-t pt-6',
    header: 'flex flex-wrap items-center justify-between gap-3',
    heading: 'font-serif text-heading text-text-primary',
    composer: 'mt-5',
    prompt:
      'flex h-control-md w-full cursor-text items-center border border-border-default bg-surface-page px-3 text-left text-ui text-text-muted transition-colors duration-(--duration-fast) hover:border-border-strong',
    editor: 'border border-border-default bg-surface-page px-3 py-2',
    composerActions: 'mt-2 flex items-center justify-end gap-2',
    refusal: 'text-ui text-text-muted',
    error: 'mt-2 text-ui text-status-text',
    feed: 'mt-6 flex flex-col',
    dayGroup: 'mt-7 first:mt-0',
    day: 'flex items-center gap-2 font-mono text-text-muted text-label tracking-[0.14em] uppercase after:h-px after:flex-1 after:bg-border-default',
    entry: 'mt-4 grid grid-cols-[1.5rem_minmax(0,1fr)] gap-x-3',
    author: 'flex h-6 items-center font-medium text-ui text-text-primary',
    row: 'grid grid-cols-[1rem_minmax(0,1fr)] gap-x-2 [&+&]:mt-1',
    glyph: 'flex h-6 items-center text-icon-muted',
    line: 'flex min-h-6 items-baseline gap-2 text-ui text-text-secondary',
    lineText: 'min-w-0 flex-1',
    strong: 'font-medium text-text-primary',
    arrow: 'text-text-muted',
    agent: 'text-text-muted',
    time: 'shrink-0 font-mono text-text-muted text-label tabular-nums',
    toggle: 'shrink-0 cursor-pointer font-mono text-text-muted text-label hover:text-text-primary',
    changes: 'mt-1 ml-1 flex flex-col gap-1 border-border-default border-l pl-3',
    empty: 'mt-6 text-ui text-text-muted',
    live: 'inline-block size-1.5 bg-status-fill align-middle',
  },
  variants: {
    running: { true: { live: 'animate-pulse' } },
  },
})
