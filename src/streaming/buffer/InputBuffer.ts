export interface InputBuffer {
  push: (chunk: string) => void
  flush: (position: number) => void
  charAt: (index: number) => string
  charCodeAt: (index: number) => number
  substring: (start: number, end: number) => string
  length: () => number
  currentLength: () => number
  currentBufferSize: () => number
  /**
   * Whether the input stream has been closed via `close()`. When false, more
   * chunks may still arrive, so reaching the buffered length is only the end
   * of the currently available input, not the end of the document.
   */
  isClosed: () => boolean
  /**
   * The absolute position of the first character still retained in the buffer.
   * Indices below this offset have already been flushed and can no longer be read.
   */
  offset: () => number
  isEnd: (index: number) => boolean
  close: () => void
}

// Retained input is stored as a list of string blocks rather than one flat
// string that is re-concatenated on every push. This keeps a single-character
// chunk feed linear: appending only adds to a (coalesced) block, and reads
// locate the containing block using a moving cursor.
const blockCoalesceLimit = 4096

export function createInputBuffer(): InputBuffer {
  const blocks: string[] = []
  let offset = 0
  let currentLength = 0
  let closed = false

  // Cached block lookup: cursorBlock is the block containing the most recently
  // accessed index, with [blockStart, blockEnd) its absolute position range.
  let cursorBlock = 0
  let blockStart = 0
  let blockEnd = 0

  function ensure(index: number) {
    if (index < offset) {
      throw new Error(`${indexOutOfRangeMessage} (index: ${index}, offset: ${offset})`)
    }

    if (index >= currentLength) {
      if (!closed) {
        throw new Error(`${indexOutOfRangeMessage} (index: ${index})`)
      }
    }
  }

  function push(chunk: string) {
    if (chunk.length === 0) {
      return
    }

    currentLength += chunk.length

    // coalesce small appends into the last block to keep the block count bounded
    const last = blocks.length - 1
    if (last >= 0 && blocks[last].length < blockCoalesceLimit) {
      blocks[last] += chunk
      if (cursorBlock === last) {
        blockEnd += chunk.length
      }
    } else {
      blocks.push(chunk)
      if (blocks.length === 1) {
        blockStart = offset
        blockEnd = offset + blocks[0].length
      }
    }
  }

  /**
   * Move the lookup cursor to the block containing the given absolute index.
   */
  function seek(index: number) {
    while (cursorBlock < blocks.length - 1 && index >= blockEnd) {
      blockStart = blockEnd
      cursorBlock++
      blockEnd = blockStart + blocks[cursorBlock].length
    }
    while (cursorBlock > 0 && index < blockStart) {
      blockEnd = blockStart
      cursorBlock--
      blockStart = blockEnd - blocks[cursorBlock].length
    }
  }

  function flush(position: number) {
    if (position > currentLength) {
      return
    }

    // Drop whole blocks that lie entirely before the flush position, then trim
    // the surviving first block. Rebuilding blocks (rather than slicing one
    // giant string) avoids keeping hidden parent-string references alive.
    let discard = position - offset
    while (discard > 0 && blocks.length > 0 && blocks[0].length <= discard) {
      discard -= blocks[0].length
      blocks.shift()
    }

    if (blocks.length > 0 && discard > 0) {
      blocks[0] = blocks[0].slice(discard)
    }

    offset = position
    cursorBlock = 0
    blockStart = offset
    blockEnd = offset + (blocks[0]?.length ?? 0)
  }

  function charAt(index: number): string {
    if (index < offset) {
      ensure(index)
    }
    if (index >= currentLength) {
      return ''
    }

    seek(index)
    return blocks[cursorBlock].charAt(index - blockStart)
  }

  function charCodeAt(index: number): number {
    if (index < offset) {
      ensure(index)
    }
    if (index >= currentLength) {
      return Number.NaN
    }

    seek(index)
    return blocks[cursorBlock].charCodeAt(index - blockStart)
  }

  function substring(start: number, end: number): string {
    if (start < offset) {
      ensure(start)
    }

    // While the input is still streaming, `end` may intentionally reach (or
    // pass) the current length: clamp it and return the available fragment
    // instead of throwing, so parsers can read right up to the buffered edge.
    const clampedEnd = Math.min(end, currentLength)
    if (clampedEnd < currentLength && clampedEnd > offset) {
      ensure(clampedEnd - 1) // -1 because end is excluded
    }

    if (start >= clampedEnd) {
      return ''
    }

    // gather the blocks overlapping [start, clampedEnd)
    const parts: string[] = []
    let blockIndex = 0
    let current = offset
    while (blockIndex < blocks.length) {
      const block = blocks[blockIndex]
      const next = current + block.length
      if (start < next) {
        const localStart = start - current
        const localEnd = Math.min(clampedEnd, next) - current
        parts.push(block.slice(localStart, localEnd))
        if (clampedEnd <= next) {
          break
        }
      }
      current = next
      blockIndex++
    }

    return parts.join('')
  }

  function length(): number {
    if (!closed) {
      throw new Error('Cannot get length: input is not yet closed')
    }

    return currentLength
  }

  function isEnd(index: number): boolean {
    // An index at or beyond the currently buffered length is the end of the
    // *available* input regardless of whether more chunks will arrive: callers
    // distinguish a real end-of-input via the closed flag when they need to.
    // Only indices below the flushed offset are genuinely invalid.
    if (index < offset) {
      ensure(index)
    }

    return index >= currentLength
  }

  function close() {
    closed = true
  }

  return {
    push,
    flush,
    charAt,
    charCodeAt,
    substring,
    length,
    currentLength: () => currentLength,
    currentBufferSize: () => currentLength - offset,
    isClosed: () => closed,
    offset: () => offset,
    isEnd,
    close
  }
}

const indexOutOfRangeMessage = 'Index out of range, please configure a larger buffer size'
