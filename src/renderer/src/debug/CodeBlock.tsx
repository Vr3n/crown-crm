import { useMemo } from 'react'
import { tokenize, type Tone } from './highlight'

/**
 * Payload rendering with syntax colour.
 *
 * Colour here is the only thing separating a key from a value at a glance, so
 * the tones are theme tokens rather than fixed hex: they are already tuned for
 * contrast on both the cream and the dark surface.
 *
 * Very large payloads fall back to plain text. A trace can carry a thousand-row
 * result, and ten thousand spans is worse than no colour at all.
 */

const MAX_TOKENS_CHARS = 40_000

const TONE_CLASS: Record<Tone, string> = {
  plain: 'text-foreground/85',
  key: 'text-primary',
  string: 'text-success',
  number: 'text-stamp',
  literal: 'text-warning',
  punct: 'text-muted-foreground',
  keyword: 'font-semibold text-primary',
  comment: 'italic text-muted-foreground',
  operator: 'text-muted-foreground',
  ident: 'text-info'
}

export function CodeBlock({
  text,
  language
}: {
  text: string
  language: 'json' | 'sql'
}): React.JSX.Element {
  const tokens = useMemo(
    () => (text.length > MAX_TOKENS_CHARS ? null : tokenize(text, language)),
    [text, language]
  )

  return (
    <pre className="whitespace-pre-wrap break-words p-3 font-mono text-[0.6875rem] leading-[1.6] text-foreground">
      {tokens
        ? tokens.map((token, index) => (
            <span key={index} className={TONE_CLASS[token.tone]}>
              {token.text}
            </span>
          ))
        : text}
    </pre>
  )
}

export function JsonBlock({ value }: { value: unknown }): React.JSX.Element {
  return <CodeBlock text={serialize(value)} language="json" />
}

function serialize(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}
