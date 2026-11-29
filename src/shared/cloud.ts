// Private cloud song library: shared constants (main and renderer).

/** Where people ask for a library access code. */
export const SUPPORT_EMAIL = 'bagsprin@gmail.com'

/** "nlp-7kq4 x9mz t2hd" → "NLP-7KQ4-X9MZ-T2HD"; anything else is returned trimmed and upper-cased. */
export function formatCloudCode(input: string): string {
  let c = input.toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (c.length === 15 && c.startsWith('NLP')) c = c.slice(3)
  return c.length === 12 ? `NLP-${c.slice(0, 4)}-${c.slice(4, 8)}-${c.slice(8)}` : input.trim().toUpperCase()
}

export const isCloudCode = (input: string): boolean => /^NLP-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(formatCloudCode(input))
