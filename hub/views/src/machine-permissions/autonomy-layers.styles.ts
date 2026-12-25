import { variant } from '@bottega/hub-ui/text/variant'

export const autonomyLayersStyles = variant({
  slots: {
    named: 'inline-flex items-center gap-1 whitespace-nowrap text-text-primary',
    select: 'w-auto min-w-24',
    hint: 'block text-text-muted text-label',
    value: 'font-mono text-ui',
    effect: 'block font-medium font-mono text-ui text-text-primary',
  },
  variants: {
    set: {
      true: { value: 'text-text-primary' },
      false: { value: 'text-text-muted' },
    },
  },
})
