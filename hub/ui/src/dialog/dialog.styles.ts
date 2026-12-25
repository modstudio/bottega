import { variant } from '../text/variant.ts'

export const dialogStyles = variant({
  slots: {
    root: 'border border-border-default bg-surface-overlay text-text-primary shadow-overlay backdrop:bg-scrim transition-[opacity,scale] duration-(--duration-base) starting:scale-98 starting:opacity-0',
    frame: 'flex max-h-[inherit] flex-col',
    header: 'flex items-start gap-3 px-5 pt-5 pb-3',
    heading: 'min-w-0 flex-1',
    title: 'font-semibold text-heading',
    description: 'mt-1 text-text-secondary',
    body: 'min-h-0 overflow-y-auto px-5 pb-4',
    footer: 'flex justify-end gap-2 border-border-default border-t px-5 py-3',
  },
  variants: {
    size: {
      sm: { root: 'w-[min(24rem,calc(100vw-2rem))]' },
      md: { root: 'w-[min(32rem,calc(100vw-2rem))]' },
      lg: { root: 'w-[min(40rem,calc(100vw-2rem))]' },
      full: { root: 'h-dvh w-screen max-w-none' },
      stage: {
        root: 'h-dvh max-h-none w-screen max-w-none border-0 bg-transparent shadow-none backdrop:backdrop-blur-xs',
      },
    },
    chromeless: {
      true: { root: 'fixed inset-x-0 mx-auto' },
      false: { root: 'fixed inset-0 m-auto max-h-[calc(100dvh-2rem)]' },
    },
  },
  defaultVariants: { size: 'md', chromeless: false },
})
