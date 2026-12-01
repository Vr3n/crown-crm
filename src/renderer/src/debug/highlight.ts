/**
 * Small tokenizers for the two payload shapes the debugger shows.
 *
 * A highlighting dependency would be larger than the rest of this feature. Both
 * grammars are tiny and we only need colour, not a parse tree, so a single pass
 * that classifies runs is enough. Anything the scanner does not recognise comes
 * back as `plain` and is rendered unchanged.
 */

export type Tone =
  | 'plain'
  | 'key'
  | 'string'
  | 'number'
  | 'literal'
  | 'punct'
  | 'keyword'
  | 'comment'
  | 'operator'
  | 'ident'

export interface Token {
  text: string
  tone: Tone
}

const JSON_PUNCT = new Set(['{', '}', '[', ']', ',', ':'])
const JSON_LITERAL = /^(?:true|false|null)/
const JSON_NUMBER = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/

export function highlightJson(text: string): Token[] {
  const tokens: Token[] = []
  let index = 0

  while (index < text.length) {
    const char = text[index]

    if (char === '"') {
      let end = index + 1
      while (end < text.length) {
        if (text[end] === '\\') {
          end += 2
          continue
        }
        if (text[end] === '"') {
          end += 1
          break
        }
        end += 1
      }
      // A string is a key when the next meaningful character is a colon.
      let lookahead = end
      while (lookahead < text.length && /\s/.test(text[lookahead])) lookahead += 1
      tokens.push({
        text: text.slice(index, end),
        tone: text[lookahead] === ':' ? 'key' : 'string'
      })
      index = end
      continue
    }

    if (char === '-' || (char >= '0' && char <= '9')) {
      const match = JSON_NUMBER.exec(text.slice(index))
      if (match) {
        tokens.push({ text: match[0], tone: 'number' })
        index += match[0].length
        continue
      }
    }

    const literal = JSON_LITERAL.exec(text.slice(index))
    if (literal) {
      tokens.push({ text: literal[0], tone: 'literal' })
      index += literal[0].length
      continue
    }

    if (JSON_PUNCT.has(char)) {
      tokens.push({ text: char, tone: 'punct' })
      index += 1
      continue
    }

    let end = index + 1
    while (
      end < text.length &&
      !JSON_PUNCT.has(text[end]) &&
      text[end] !== '"' &&
      !(text[end] >= '0' && text[end] <= '9')
    ) {
      end += 1
    }
    tokens.push({ text: text.slice(index, end), tone: 'plain' })
    index = end
  }

  return tokens
}

const SQL_KEYWORDS = new Set(
  `select from where join left right inner outer cross on using group by order having limit offset
   insert into values update set delete create table index view trigger drop alter add column rename
   primary key foreign references unique not null default as and or in is like between case when then
   else end union all distinct exists asc desc with recursive returning conflict do nothing begin commit
   rollback savepoint release pragma analyze vacuum explain cascade restrict if`
    .split(/\s+/)
    .filter(Boolean)
)

const SQL_FUNCTIONS = new Set(
  `count sum avg min max coalesce ifnull nullif cast substr substring length round abs lower upper trim
   date datetime julianday strftime total group_concat json_extract row_number`
    .split(/\s+/)
    .filter(Boolean)
)

export function highlightSql(text: string): Token[] {
  const tokens: Token[] = []
  let index = 0

  while (index < text.length) {
    const char = text[index]

    if (char === '-' && text[index + 1] === '-') {
      const end = text.indexOf('\n', index)
      const stop = end === -1 ? text.length : end
      tokens.push({ text: text.slice(index, stop), tone: 'comment' })
      index = stop
      continue
    }

    if (char === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2)
      const stop = end === -1 ? text.length : end + 2
      tokens.push({ text: text.slice(index, stop), tone: 'comment' })
      index = stop
      continue
    }

    if (char === "'") {
      let end = index + 1
      while (end < text.length) {
        if (text[end] === "'" && text[end + 1] === "'") {
          end += 2
          continue
        }
        if (text[end] === "'") {
          end += 1
          break
        }
        end += 1
      }
      tokens.push({ text: text.slice(index, end), tone: 'string' })
      index = end
      continue
    }

    if (char === '"' || char === '`') {
      const close = text.indexOf(char, index + 1)
      const stop = close === -1 ? text.length : close + 1
      tokens.push({ text: text.slice(index, stop), tone: 'ident' })
      index = stop
      continue
    }

    if (char >= '0' && char <= '9') {
      const match = /^\d+(?:\.\d+)?/.exec(text.slice(index))
      const run = match ? match[0] : char
      tokens.push({ text: run, tone: 'number' })
      index += run.length
      continue
    }

    if (/[A-Za-z_]/.test(char)) {
      let end = index + 1
      while (end < text.length && /[A-Za-z0-9_]/.test(text[end])) end += 1
      const word = text.slice(index, end)
      const lower = word.toLowerCase()
      const tone: Tone = SQL_KEYWORDS.has(lower)
        ? 'keyword'
        : SQL_FUNCTIONS.has(lower)
          ? 'ident'
          : 'plain'
      tokens.push({ text: word, tone })
      index = end
      continue
    }

    if ('(),.;*'.includes(char)) {
      tokens.push({ text: char, tone: 'punct' })
      index += 1
      continue
    }

    if ('=<>!+-/%|'.includes(char)) {
      tokens.push({ text: char, tone: 'operator' })
      index += 1
      continue
    }

    let end = index + 1
    while (end < text.length && /\s/.test(text[end])) end += 1
    tokens.push({ text: text.slice(index, end), tone: 'plain' })
    index = end
  }

  return tokens
}

export function tokenize(text: string, language: 'json' | 'sql'): Token[] {
  return language === 'json' ? highlightJson(text) : highlightSql(text)
}
