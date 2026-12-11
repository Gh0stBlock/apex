/**
 * Account badge colours. The letter on a badge is white, so every colour keeps it readable in both
 * themes. The first six are the original palette, in its order: a new account still takes the
 * colour its position gave it before.
 */
export const ACCOUNT_COLORS = [
  '#D97757', '#6A9BCC', '#788C5D', '#B38FD1', '#C9A227', '#5FA8A0',
  '#DC4C4C', '#C2557A', '#E07AA8', '#9B5DE5', '#6C63D9', '#3F6FD8',
  '#2B8CBE', '#4B9485', '#2E9E6A', '#7E9C2E', '#E08A2E', '#A67C52',
  '#7A6A5C', '#5B6470'
] as const

/** A colour as the badge's inline style takes it: `#RRGGBB`, nothing else. */
export function isAccountColor(value: unknown): value is string {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)
}

export function sameAccountColor(a: string | undefined, b: string | undefined): boolean {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase()
}
