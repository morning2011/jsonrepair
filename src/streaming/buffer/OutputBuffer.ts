import { isWhitespace } from '../../utils/stringUtils.js'

export interface OutputBuffer {
  push: (text: string) => void
  unshift: (text: string) => void
  remove: (start: number, end?: number) => void
  insertAt: (index: number, text: string) => void
  length: () => number
  flush: () => void

  stripLastOccurrence: (textToStrip: string, stripRemainingText?: boolean) => void
  insertBeforeLastWhitespace: (textToInsert: string) => void
  endsWithIgnoringWhitespace: (char: string) => boolean
  // discard all retained output at or after the given absolute length, used to
  // roll back a tentatively emitted value when streaming suspends
  truncateTo: (absoluteLength: number) => void

  /**
   * The absolute position of the first character still retained in the buffer.
   * Content before this offset has already been written out and can no longer
   * be changed via `remove`, `insertAt`, `unshift`, etc.
   */
  offset: () => number
}

export interface OutputBufferOptions {
  write: (chunk: string) => void
  chunkSize: number
  bufferSize: number
}

export function createOutputBuffer({
  write,
  chunkSize,
  bufferSize
}: OutputBufferOptions): OutputBuffer {
  // The retained output is kept as a list of string segments instead of one
  // growing string: emitting a chunk only shifts the segment list, so already
  // written output becomes garbage collectable and memory stays bounded.
  const segments: string[] = []
  let retainedLength = 0
  let offset = 0

  // Adjacent pushes shorter than this are merged into one segment to avoid a
  // segment-per-character blow-up when the input arrives in very small chunks.
  const coalesceThreshold = 4096

  function length(): number {
    return offset + retainedLength
  }

  /**
   * Materialize the retained segments into a single flat string.
   */
  function joinSegments(): string {
    if (segments.length === 1) {
      return segments[0]
    }

    const joined = segments.join('')
    segments.length = 0
    segments.push(joined)
    return joined
  }

  /**
   * Find the segment and local index inside it for an absolute position.
   * The position must point inside the retained buffer.
   */
  function locate(absoluteIndex: number): [number, number] {
    let remaining = absoluteIndex - offset
    for (let s = 0; s < segments.length; s++) {
      const segment = segments[s]
      if (remaining <= segment.length) {
        return [s, remaining]
      }
      remaining -= segment.length
    }

    return [segments.length - 1, segments[segments.length - 1].length]
  }

  /**
   * Emit complete output chunks. A chunk is never split in the middle of a
   * surrogate pair, so multibyte characters stay intact across writes.
   */
  function flushChunks(minSize = bufferSize) {
    while (retainedLength >= minSize + chunkSize) {
      let end = chunkSize

      // never split a high surrogate from its trailing low surrogate
      if (isHighSurrogate(segments, end)) {
        end -= 1
      }

      // gather the head spanning as many whole segments as needed
      const headParts: string[] = []
      let remaining = end
      while (remaining > 0 && segments.length > 0) {
        const segment = segments[0]
        if (segment.length <= remaining) {
          headParts.push(segment)
          remaining -= segment.length
          segments.shift()
        } else {
          headParts.push(segment.slice(0, remaining))
          segments[0] = segment.slice(remaining)
          remaining = 0
        }
      }

      write(headParts.join(''))
      offset += end
      retainedLength -= end
    }
  }

  function flush() {
    flushChunks(0)

    if (retainedLength > 0) {
      const remainder = joinSegments()
      write(remainder)
      offset += remainder.length
      retainedLength = 0
      segments.length = 0
    }
  }

  function push(text: string) {
    if (text.length === 0) {
      return
    }

    // Coalesce tiny writes into the last segment so the segment count stays
    // bounded. Without this, feeding one character per chunk would accumulate
    // a segment per character and make the join/strip operations below
    // quadratic. The cap keeps each coalesced segment modest while allowing
    // bulk writes to remain their own segment.
    const last = segments.length - 1
    if (last >= 0 && segments[last].length < coalesceThreshold) {
      segments[last] += text
    } else {
      segments.push(text)
    }
    retainedLength += text.length
    flushChunks()
  }

  function unshift(text: string) {
    if (offset > 0) {
      throw new Error(`Cannot unshift: ${flushedMessage}`)
    }

    segments.unshift(text)
    retainedLength += text.length
    flushChunks()
  }

  function remove(start: number, end?: number) {
    if (start < offset) {
      throw new Error(`Cannot remove: ${flushedMessage}`)
    }

    const text = joinSegments()
    const localStart = start - offset
    const removed =
      end !== undefined
        ? text.slice(0, localStart) + text.slice(end - offset)
        : text.slice(0, localStart)

    segments.length = 0
    segments.push(removed)
    retainedLength = removed.length
  }

  function truncateTo(absoluteLength: number) {
    if (absoluteLength < offset) {
      throw new Error(`Cannot truncate: ${flushedMessage}`)
    }

    const localLength = absoluteLength - offset
    const text = joinSegments().slice(0, localLength)

    segments.length = 0
    segments.push(text)
    retainedLength = text.length
  }

  function insertAt(index: number, text: string) {
    if (index < offset) {
      throw new Error(`Cannot insert: ${flushedMessage}`)
    }

    const [segmentIndex, localIndex] = locate(index)
    const segment = segments[segmentIndex]
    segments[segmentIndex] = segment.slice(0, localIndex) + text + segment.slice(localIndex)
    retainedLength += text.length
  }

  function stripLastOccurrence(textToStrip: string, stripRemainingText = false) {
    const text = joinSegments()
    const bufferIndex = text.lastIndexOf(textToStrip)

    if (bufferIndex !== -1) {
      const stripped = stripRemainingText
        ? text.substring(0, bufferIndex)
        : text.substring(0, bufferIndex) + text.substring(bufferIndex + textToStrip.length)

      segments.length = 0
      segments.push(stripped)
      retainedLength = stripped.length
    }
  }

  function insertBeforeLastWhitespace(textToInsert: string) {
    const text = joinSegments()
    let bufferIndex = text.length // index relative to the start of the buffer, not taking `offset` into account

    if (!isWhitespace(text, bufferIndex - 1)) {
      // no trailing whitespaces
      push(textToInsert)
      return
    }

    while (isWhitespace(text, bufferIndex - 1)) {
      bufferIndex--
    }

    if (bufferIndex <= 0) {
      throw new Error(`Cannot insert: ${flushedMessage}`)
    }

    segments.length = 0
    segments.push(text.substring(0, bufferIndex) + textToInsert + text.substring(bufferIndex))
    retainedLength += textToInsert.length
    flushChunks()
  }

  function endsWithIgnoringWhitespace(char: string): boolean {
    // scan from the end of the retained buffer without joining segments when possible
    let segmentIndex = segments.length - 1
    let localIndex = segmentIndex >= 0 ? segments[segmentIndex].length - 1 : -1
    const targetCode = char.charCodeAt(0)

    while (segmentIndex >= 0) {
      const code = segments[segmentIndex].charCodeAt(localIndex)
      if (code === targetCode) {
        return true
      }

      if (!isWhitespaceCode(code)) {
        return false
      }

      localIndex--
      if (localIndex < 0) {
        segmentIndex--
        localIndex = segmentIndex >= 0 ? segments[segmentIndex].length - 1 : -1
      }
    }

    return false
  }

  return {
    push,
    unshift,
    remove,
    insertAt,
    length,
    flush,

    stripLastOccurrence,
    insertBeforeLastWhitespace,
    endsWithIgnoringWhitespace,
    truncateTo,
    offset: () => offset
  }
}

function isWhitespaceCode(code: number): boolean {
  return code === 0x20 || code === 0x0a || code === 0x09 || code === 0x0d
}

function isHighSurrogate(segments: string[], index: number): boolean {
  let remaining = index
  for (const segment of segments) {
    if (remaining < segment.length) {
      const code = segment.charCodeAt(remaining)
      return code >= 0xd800 && code <= 0xdbff
    }
    remaining -= segment.length
  }

  return false
}

const flushedMessage = 'start of the output is already flushed from the buffer'
