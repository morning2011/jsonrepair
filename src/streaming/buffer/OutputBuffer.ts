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

  /**
   * Start a framing hold: while active, generated output is accumulated
   * without being written downstream, so the very beginning of the document
   * (for example the opening `[` of an NDJSON array wrapper) can still be
   * prepended even after a large first record was fully repaired.
   */
  beginHold: () => void
  /**
   * Release a framing hold: the accumulated output (including any prepended
   * frame prefix) is written downstream in `chunkSize` pieces and the buffer
   * returns to its normal moving-window behaviour.
   */
  commitHold: () => void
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
  let buffer = ''
  let offset = 0

  // Framing hold state. While `hold` is true, chunks that the moving window
  // would write downstream are instead kept in `holdChunks`, so the live
  // `buffer` stays small (bounded by the window) even when the held first
  // record is many megabytes. `holdPrefix` carries the frame prefix (the
  // opening `[\n`) that must precede every held byte.
  let hold = false
  const holdChunks: string[] = []
  let holdPrefix = ''

  function flushChunks(minSize = bufferSize) {
    while (buffer.length >= minSize + chunkSize) {
      const chunk = buffer.substring(0, chunkSize)
      if (hold) {
        holdChunks.push(chunk)
      } else {
        write(chunk)
      }
      offset += chunkSize
      buffer = buffer.substring(chunkSize)
    }
  }

  /**
   * Deliver the internally compacted hold head (frame prefix first, then the
   * chunks the moving window already split off) to the downstream writer.
   * The live `buffer` stays as the active tail and the buffer returns to its
   * normal moving-window behaviour, without ever materializing the whole held
   * record as one string.
   */
  function releaseHoldHead() {
    // The compacted hold chunks were already counted in `offset` when the
    // moving window split them off; only the frame prefix (added via unshift)
    // is not part of that accounting.
    if (holdPrefix.length > 0) {
      write(holdPrefix)
      offset += holdPrefix.length
      holdPrefix = ''
    }

    for (const chunk of holdChunks) {
      write(chunk)
    }
    holdChunks.length = 0
    hold = false
  }

  function flush() {
    if (hold) {
      // End of input while still holding (a single document, no NDJSON
      // transition): deliver the compacted head, then let the normal flush
      // write the remaining live tail.
      releaseHoldHead()
    }

    flushChunks(0)

    if (buffer.length > 0) {
      write(buffer)
      offset += buffer.length
      buffer = ''
    }
  }

  function beginHold() {
    hold = true
    holdChunks.length = 0
    holdPrefix = ''
  }

  function commitHold() {
    if (!hold) {
      return
    }

    // The NDJSON frame prefix and the whole first root value are the held
    // head; release it in the already-compacted chunks and continue with the
    // normal windowed output for the remaining records.
    releaseHoldHead()
    flushChunks(0)
  }

  function push(text: string) {
    buffer += text
    flushChunks()
  }

  function unshift(text: string) {
    if (hold) {
      // The frame prefix must be at the very front of the held head, ahead
      // of the chunks already compacted into `holdChunks`.
      holdPrefix = text + holdPrefix
      return
    }

    if (offset > 0) {
      throw new Error(`Cannot unshift: ${flushedMessage}`)
    }

    buffer = text + buffer
    flushChunks()
  }

  function remove(start: number, end?: number) {
    if (start < offset) {
      throw new Error(`Cannot remove: ${flushedMessage}`)
    }

    if (end !== undefined) {
      buffer = buffer.substring(0, start - offset) + buffer.substring(end - offset)
    } else {
      buffer = buffer.substring(0, start - offset)
    }
  }

  function insertAt(index: number, text: string) {
    if (index < offset) {
      throw new Error(`Cannot insert: ${flushedMessage}`)
    }

    buffer = buffer.substring(0, index - offset) + text + buffer.substring(index - offset)
  }

  function length(): number {
    return offset + buffer.length
  }

  function stripLastOccurrence(textToStrip: string, stripRemainingText = false) {
    const bufferIndex = buffer.lastIndexOf(textToStrip)

    if (bufferIndex !== -1) {
      if (stripRemainingText) {
        buffer = buffer.substring(0, bufferIndex)
      } else {
        buffer =
          buffer.substring(0, bufferIndex) + buffer.substring(bufferIndex + textToStrip.length)
      }
    }
  }

  function insertBeforeLastWhitespace(textToInsert: string) {
    let bufferIndex = buffer.length // index relative to the start of the buffer, not taking `offset` into account

    if (!isWhitespace(buffer, bufferIndex - 1)) {
      // no trailing whitespaces
      push(textToInsert)
      return
    }

    while (isWhitespace(buffer, bufferIndex - 1)) {
      bufferIndex--
    }

    if (bufferIndex <= 0) {
      throw new Error(`Cannot insert: ${flushedMessage}`)
    }

    buffer = buffer.substring(0, bufferIndex) + textToInsert + buffer.substring(bufferIndex)
    flushChunks()
  }

  function endsWithIgnoringWhitespace(char: string): boolean {
    let i = buffer.length - 1

    while (i > 0) {
      if (char === buffer.charAt(i)) {
        return true
      }

      if (!isWhitespace(buffer, i)) {
        return false
      }

      i--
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

    beginHold,
    commitHold
  }
}

const flushedMessage = 'start of the output is already flushed from the buffer'
