/** How Apex writes a time: in the language of the app, whatever the system's, on a 24-hour clock. */
export const dateLocale = (language: string | undefined): string => language === 'en' ? 'en-GB' : 'fr-FR'
export const hourMinute = (ms: number, language: string | undefined): string => new Date(ms).toLocaleTimeString(dateLocale(language), { hour: '2-digit', minute: '2-digit' })

/** How long ago, then the date once a month has passed. */
export function timeAgo(ms: number, language: string | undefined): string {
  const en = language === 'en', ago = (value: string) => en ? `${value} ago` : `il y a ${value}`
  const min = Math.round((Date.now() - ms) / 60_000), hours = Math.round(min / 60), days = Math.round(hours / 24)
  if (min < 1) return en ? 'just now' : 'à l’instant'
  if (min < 60) return ago(`${min} min`)
  if (hours < 24) return ago(`${hours} h`)
  if (days < 30) return ago(`${days} ${en ? 'd' : 'j'}`)
  return new Date(ms).toLocaleDateString(dateLocale(language), { day: 'numeric', month: 'short', year: 'numeric' })
}
