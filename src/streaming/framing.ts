/**
 * Incremental, lexical framer for newline-delimited root records.
 *
 * The streaming repair parser is a single state machine that can repair a
 * document incrementally, but one parser step (for example parsing a long
 * string) scans a whole token in one go. When a token is larger than the
 * currently buffered input that scan would run past the available data.
 *
 * The framer partitions the incoming character stream into segments that end
 * at a root-level line break (a newline at bracket depth zero, outside of a
 * string or comment). Feeding these complete segments to the parser guarantees
 * that every record - and therefore every token inside it - is fully present
 * when it is parsed. The segments are plain, in-order slices of the input, so
 * the parser observes exactly the same character stream as without framing.
 *
 * The scanner runs directly over each incoming chunk (O(n) total, no growing
 * rope), carrying only lexical state between chunks. The framer only influences
 * *when* data is handed to the parser; `finish()` always flushes the remaining
 * tail and the core performs a final unrestricted parse, so a mis-detected
 * boundary can never change the repaired output.
 */

export interface RootFramer {
  /** Push a chunk; returns zero or more complete segments (in order). */
  push: (chunk: string) => string[]
  /** Finish framing; returns the final, not-yet-terminated segment. */
  finish: () => string[]
}

const DOUBLE_QUOTE = '"'
const SINGLE_QUOTE = "'"
const BACKTICK = '`'
const BACKSLASH = '\\'
const NEWLINE = '\n'
const CARRIAGE_RETURN = '\r'
const SLASH = '/'
const STAR = '*'

const SPECIAL_DOUBLE_QUOTES = new Set(['“', '”'])
const SPECIAL_SINGLE_QUOTES = new Set(['‘', '’', '´'])

function isQuoteStart(char: string): string | null {
  if (
    char === DOUBLE_QUOTE ||
    char === SINGLE_QUOTE ||
    char === BACKTICK ||
    SPECIAL_DOUBLE_QUOTES.has(char) ||
    SPECIAL_SINGLE_QUOTES.has(char)
  ) {
    return char
  }
  return null
}

function isWhitespaceChar(char: string): boolean {
  return char === ' ' || char === '\t' || char === NEWLINE || char === CARRIAGE_RETURN
}

export function createRootFramer(): RootFramer {
  // lexical state carried across chunks
  let depth = 0 // nesting of (), [], {} at the current position
  let quote: string | null = null // active string quote, if any
  let escaped = false // previous character was a backslash inside a string
  let lineComment = false // inside a // comment until end of line
  let blockComment = false // inside a /* ... */ comment
  let fence = false // inside a ``` markdown fence
  let atLineStart = true // current position is at the start of a line

  // Complete previous chunks (and chunk tails) that belong to the segment
  // currently being collected. Joined only when a segment is emitted.
  let segmentParts: string[] = []

  function push(chunk: string): string[] {
    const segments: string[] = []
    const n = chunk.length
    let j = 0
    // Offset within `chunk` where the open segment's slice of this chunk starts.
    let segStart = 0

    const emitAt = (endExclusive: number) => {
      const parts = segmentParts
      segmentParts = []
      parts.push(chunk.substring(segStart, endExclusive))
      segments.push(parts.join(''))
      segStart = endExclusive
    }

    while (j < n) {
      const char = chunk.charAt(j)
      const next = j + 1 < n ? chunk.charAt(j + 1) : ''

      if (lineComment) {
        if (char === NEWLINE || char === CARRIAGE_RETURN) {
          lineComment = false
          atLineStart = true
          j = char === CARRIAGE_RETURN && next === NEWLINE ? j + 2 : j + 1
        } else {
          j++
        }
        continue
      }

      if (blockComment) {
        if (char === STAR && next === SLASH) {
          blockComment = false
          j += 2
          continue
        }
        if (char === NEWLINE || char === CARRIAGE_RETURN) {
          atLineStart = true
          if (char === CARRIAGE_RETURN && next === NEWLINE) {
            j += 2
            continue
          }
        }
        j++
        continue
      }

      if (fence) {
        if (atLineStart && char === BACKTICK && chunk.substr(j, 3) === '```') {
          let k = j + 3
          while (k < n && isWhitespaceChar(chunk.charAt(k))) {
            k++
          }
          if (k >= n || chunk.charAt(k) === NEWLINE || chunk.charAt(k) === CARRIAGE_RETURN) {
            fence = false
            j = k
            if (j < n && (chunk.charAt(j) === NEWLINE || chunk.charAt(j) === CARRIAGE_RETURN)) {
              j =
                chunk.charAt(j) === CARRIAGE_RETURN && chunk.charAt(j + 1) === NEWLINE
                  ? j + 2
                  : j + 1
            }
            atLineStart = true
            continue
          }
        }
        if (char === NEWLINE || char === CARRIAGE_RETURN) {
          atLineStart = true
          if (char === CARRIAGE_RETURN && next === NEWLINE) {
            j += 2
            continue
          }
        } else if (atLineStart && !isWhitespaceChar(char)) {
          atLineStart = false
        }
        j++
        continue
      }

      if (quote !== null) {
        if (escaped) {
          escaped = false
        } else if (char === BACKSLASH) {
          escaped = true
        } else if (char === quote) {
          quote = null
        }
        // raw newlines inside a quoted string are not record boundaries
        if (char === NEWLINE || char === CARRIAGE_RETURN) {
          atLineStart = true
          if (char === CARRIAGE_RETURN && next === NEWLINE) {
            j += 2
            continue
          }
        } else if (atLineStart && !isWhitespaceChar(char)) {
          atLineStart = false
        }
        j++
        continue
      }

      // outside any string/comment/fence
      if (atLineStart && char === BACKTICK && chunk.substr(j, 3) === '```') {
        fence = true
        atLineStart = false
        j += 3
        continue
      }

      const openedQuote = isQuoteStart(char)
      if (openedQuote !== null) {
        quote = openedQuote
        escaped = false
        atLineStart = false
        j++
        continue
      }

      if (char === SLASH && next === SLASH) {
        lineComment = true
        j += 2
        continue
      }

      if (char === SLASH && next === STAR) {
        blockComment = true
        j += 2
        continue
      }

      if (char === '{' || char === '[' || char === '(') {
        depth++
        atLineStart = false
        j++
        continue
      }

      if (char === '}' || char === ']' || char === ')') {
        if (depth > 0) {
          depth--
        }
        atLineStart = false
        j++
        continue
      }

      if (char === NEWLINE || char === CARRIAGE_RETURN) {
        const end = char === CARRIAGE_RETURN && next === NEWLINE ? j + 2 : j + 1
        atLineStart = true

        if (depth === 0) {
          emitAt(end)
        }
        j = end
        continue
      }

      if (!isWhitespaceChar(char)) {
        atLineStart = false
      }
      j++
    }

    // Keep the un-emitted tail of this chunk in the open segment.
    if (segStart < n) {
      segmentParts.push(chunk.substring(segStart))
    }
    return segments
  }

  function finish(): string[] {
    const segments: string[] = []
    if (segmentParts.length > 0) {
      segments.push(segmentParts.join(''))
      segmentParts = []
    }
    return segments
  }

  return { push, finish }
}
