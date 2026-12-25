// concern: connection password redaction
/** Removes database connection passwords from diagnostic text. */

export function redactConnectionPasswords(value: string, urls: readonly string[]): string {
  let redacted = value.replace(/(postgres(?:ql)?:\/\/[^:\s/@]+:)[^@\s/]+@/gi, '$1***@')
  for (const valueUrl of urls) {
    try {
      const encodedPassword = new URL(valueUrl).password
      const passwords = new Set([encodedPassword])
      try {
        passwords.add(decodeURIComponent(encodedPassword))
      } catch {}
      for (const password of passwords) {
        if (password) redacted = redacted.split(password).join('***')
      }
    } catch {
      // An invalid URL has no safely parseable password.
    }
  }
  return redacted
}
