import { variant } from '@bottega/hub-ui/text/variant'

export const taskFrameStyles = variant({
  slots: {
    stage: 'flex h-dvh items-stretch justify-center px-16 py-6 [--docs-stick:0px]',
    card: 'relative flex min-w-0 flex-1 border border-border-default bg-surface-page shadow-overlay',
    list: 'relative w-65 shrink-0 overflow-y-auto border-border-default border-r px-4 py-5',
    document: 'relative min-w-0 flex-1 overflow-y-auto *:border-x-0!',
    detail: 'relative w-(--docs-rail) shrink-0 overflow-y-auto border-border-default border-l',
    controls: 'absolute top-0 left-full ml-3 flex flex-col gap-2',
    control: 'border border-border-default bg-surface-page shadow-overlay',
  },
  variants: {
    list: { true: { card: 'max-w-[calc(54rem+var(--docs-rail)+16.25rem)]' }, false: {} },
    detail: { true: {}, false: {} },
  },
  compoundVariants: [
    { list: false, detail: true, class: { card: 'max-w-[calc(54rem+var(--docs-rail))]' } },
    { list: false, detail: false, class: { card: 'max-w-[54rem]' } },
  ],
})
