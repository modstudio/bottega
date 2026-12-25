import type { ReactNode } from 'react'
import { avatarStyles } from './avatar.styles.ts'

/** The first letters of up to two words of a name. */
const initials = (name: string) =>
  name
    .split(/[\s._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word[0])
    .join('')

/**
 * Who did something, as a mark: a person's initials, or a blank when the record does not say. The name it stands for is its accessible label only when nothing beside it says so.
 */
export function Avatar({
  name,
  labeled = false,
  icon,
}: {
  /** Stands in for the initials when there is no person to name, such as an agent's run. */
  icon?: ReactNode
  name: string | null
  /** Whether to announce the name; leave off when the name is written beside the mark. */
  labeled?: boolean
}) {
  const known = name !== null || icon !== undefined
  const mark = name ? initials(name) : (icon ?? null)
  if (!labeled) {
    return (
      <span className={avatarStyles({ known })} aria-hidden>
        {mark}
      </span>
    )
  }
  return (
    <span className={avatarStyles({ known })} role="img" aria-label={name ?? 'Unknown'}>
      {mark}
    </span>
  )
}
