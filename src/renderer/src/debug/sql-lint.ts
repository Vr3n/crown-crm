/**
 * Checks worth running on the statements this app actually issues.
 *
 * Not a SQL linter in the general sense. Four rules, each one a mistake that is
 * cheap to make in a repository and expensive to notice: reading every column,
 * a write with no `WHERE`, and a leading wildcard that cannot use an index.
 * Anything broader fires on the app's legitimate queries and trains people to
 * ignore the marks.
 */

export type SqlSeverity = 'error' | 'warn'

export interface SqlIssue {
  rule: string
  severity: SqlSeverity
  message: string
}

/**
 * Drops comments, keeping literals. A comment can contain anything, so it must
 * never satisfy a rule; a literal sometimes must be inspected, as with a leading
 * wildcard inside `LIKE`.
 */
function withoutComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ')
}

/** Drops comments and literals, for rules that must not match inside a string. */
function bare(sql: string): string {
  return withoutComments(sql).replace(/'(?:[^']|'')*'/g, "''")
}

/**
 * The lint result depends only on the statement text, so it is cached by that
 * text. The call tree and the inspector both lint every statement, and typing in
 * a filter re-renders the whole list; without this, four regexes ran per
 * statement per keystroke. Bounded so a long session cannot grow it forever.
 */
const LINT_CACHE_LIMIT = 200
const lintCache = new Map<string, SqlIssue[]>()

export function lintSql(sql: string): SqlIssue[] {
  const cached = lintCache.get(sql)
  if (cached) return cached
  const issues = lintOnce(sql)
  if (lintCache.size >= LINT_CACHE_LIMIT) {
    const oldest = lintCache.keys().next().value
    if (oldest !== undefined) lintCache.delete(oldest)
  }
  lintCache.set(sql, issues)
  return issues
}

function lintOnce(sql: string): SqlIssue[] {
  const text = bare(sql)
  const readable = withoutComments(sql)
  const issues: SqlIssue[] = []

  if (/\bselect\s+\*/i.test(text)) {
    issues.push({
      rule: 'select-star',
      severity: 'warn',
      message: 'Selects every column. Name the ones the caller reads.'
    })
  }

  if (/^\s*(?:update|delete)\b/i.test(text) && !/\bwhere\b/i.test(text)) {
    issues.push({
      rule: 'write-without-where',
      severity: 'error',
      message: 'Write with no WHERE clause. This touches every row.'
    })
  }

  if (/\blike\s+'%/i.test(readable)) {
    issues.push({
      rule: 'leading-wildcard',
      severity: 'warn',
      message: 'Leading wildcard cannot use an index, so this scans.'
    })
  }

  if (/\bnot\s+in\s*\(\s*select\b/i.test(text)) {
    issues.push({
      rule: 'not-in-subquery',
      severity: 'warn',
      message: 'NOT IN over a subquery scans and breaks on NULLs.'
    })
  }

  return issues
}

/** The worst severity in a list, for a single marker on a row. */
export function worstSeverity(issues: SqlIssue[]): SqlSeverity | null {
  if (issues.some((issue) => issue.severity === 'error')) return 'error'
  if (issues.length > 0) return 'warn'
  return null
}
