const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/
const FY_LABEL_PATTERN = /(?<!\d)(\d{4})-(\d{2})(?!\d)/
const BARE_YEAR_PATTERN = /\b(19|20)\d{2}\b(?![-/.]\d)/
const MONTH_YEAR_PATTERN =
  /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)[\s._/-]+(\d{2,4})\b/i

const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december'
]

function financialYearStarting(year: number): string {
  return `${year}-${String((year + 1) % 100).padStart(2, '0')}`
}

/** The April to March financial year a YYYY-MM-DD date belongs to, or '' when invalid. */
export function financialYearOfDate(date: string): string {
  const match = date.match(ISO_DATE_PATTERN)
  if (!match) return ''
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const parsed = new Date(Date.UTC(year, month - 1, day))
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    return ''
  }
  return month >= 4 ? financialYearStarting(year) : financialYearStarting(year - 1)
}

function expandYear(year: number): number {
  if (year >= 100) return year
  return year < 70 ? 2000 + year : 1900 + year
}

/** The financial year a file name encodes, or '' when it carries no year. */
export function financialYearFromFileName(name: string): string {
  const label = name.match(FY_LABEL_PATTERN)
  if (label) {
    const year = Number(label[1])
    // A date such as 2025-04 must not read as the year label 2025-26.
    if (label[2] === String((year + 1) % 100).padStart(2, '0')) {
      return `${year}-${label[2]}`
    }
  }

  const monthYear = name.match(MONTH_YEAR_PATTERN)
  if (monthYear) {
    const month = MONTHS.findIndex((month) =>
      month.startsWith(monthYear[1].slice(0, 3).toLowerCase())
    )
    const year = expandYear(Number(monthYear[2]))
    return month >= 3 ? financialYearStarting(year) : financialYearStarting(year - 1)
  }

  const bareYear = name.match(BARE_YEAR_PATTERN)
  if (bareYear) return financialYearStarting(Number(bareYear[0]))

  return ''
}
