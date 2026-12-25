import { variant } from '../text/variant.ts'

export const pageHeaderStyles = variant({
  slots: {
    phoneTitle: 'sr-only',
    phoneHeader: 'pt-4 pb-4',
    phoneRow: 'flex min-w-0 items-center gap-2',
    phoneActions: 'min-w-0 flex-1',
    portalRoot: 'flex min-w-0 flex-1 items-center gap-4',
    portalHeading: 'flex min-w-0 items-center gap-2',
    portalTitle: 'shrink-0 font-normal font-serif text-heading',
    portalSubtitle: 'hidden truncate text-ui text-text-muted lg:inline',
    portalActions: 'ml-auto flex shrink-0 items-center gap-2',
    pageHeader: 'flex min-w-0 flex-wrap items-end justify-between gap-x-6 gap-y-3 pt-6 pb-5',
    pageHeading: 'flex min-w-0 items-center gap-2',
    pageTitle: 'font-normal font-serif text-title tracking-tight',
    pageSubtitle: 'mt-1 truncate text-ui text-text-muted',
    pageActions: 'flex flex-wrap items-center gap-2',
    sectionHeader: 'mt-8 mb-3 flex items-baseline justify-between gap-4',
    sectionHeading: 'inline-flex items-center gap-1.5 font-normal font-serif text-body',
    sectionDetail: 'text-right text-ui text-text-muted',
  },
  variants: {
    // A phone header with no tip and no controls keeps only its hidden name and the gap above the page.
    bare: { true: { phoneHeader: 'pb-0' } },
  },
})
