/**
 * Utilities for working with UTF-16 surrogate pairs in JavaScript strings.
 *
 * Characters outside the Basic Multilingual Plane (like many emoji) are
 * encoded as two UTF-16 code units: a high (leading) surrogate followed by a
 * low (trailing) surrogate. Splitting a string between the two turns each half
 * into an unpaired surrogate, which is encoded as the replacement character
 * U+FFFD when written as UTF-8. These helpers ensure every chunk boundary
 * stays on a complete code point.
 */

export function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

export function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/**
 * Return a safe end index for taking the prefix `text.substring(0, index)`.
 * If `index` would split a surrogate pair (a high surrogate right before it
 * and its low surrogate right after), include the whole pair in the prefix by
 * moving the end one code unit forward. The returned boundary always leaves
 * complete code points on both sides, so a chunk can never contain a lone
 * surrogate.
 */
export function safeChunkEnd(text: string, index: number): number {
  if (
    index > 0 &&
    index < text.length &&
    isHighSurrogate(text.charCodeAt(index - 1)) &&
    isLowSurrogate(text.charCodeAt(index))
  ) {
    return index + 1
  }

  return index
}
