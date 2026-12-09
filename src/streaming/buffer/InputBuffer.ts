export interface InputBuffer {
  push: (chunk: string) => void
  flush: (position: number) => void
  charAt: (index: number) => string
  charCodeAt: (index: number) => number
  substring: (start: number, end: number) => string
  length: () => number
  currentLength: () => number
  currentBufferSize: () => number
  isEnd: (index: number) => boolean
  close: () => void
}

const maxHintSteps = 16
// rebuild the chunk arrays when at least this many chunks at the front are
// dropped AND at least half of the array is consumed. Rebuilding copies only
// the remaining (unflushed) chunks, so the amortized cost is O(1) per char.
const minChunksToCompact = 1024

/**
 * Create a buffer for streaming input.
 *
 * The pending input is kept as a list of chunks instead of one growing string.
 * Concatenating many small chunks into a single string creates a deep
 * concatenation tree, and reading a character from such a string gets slower the
 * deeper the tree grows. That makes character-by-character input quadratic.
 * Storing chunks separately keeps reading a character O(log n), and in practice
 * O(1) for the sequential access pattern of the parser.
 *
 * Flushed chunks are only physically removed in batches (once half of the array
 * is consumed), so flushing is amortized O(1) as well, while memory stays
 * bounded by the configured buffer window.
 */
export function createInputBuffer(): InputBuffer {
  let chunks: string[] = []
  let chunkStarts: number[] = [] // absolute index in the stream where each chunk starts
  let first = 0 // index in the arrays of the first chunk that is not yet fully flushed
  let start = 0 // absolute index of the first buffered character
  let currentLength = 0
  let closed = false
  let hint = -1 // index in the arrays of the chunk that was accessed last
  let hintStart = 0 // absolute index of the start of the hinted chunk
  let hintEnd = 0 // absolute index of the end of the hinted chunk

  function ensure(index: number) {
    if (index < start) {
      throw new Error(`${indexOutOfRangeMessage} (index: ${index}, offset: ${start})`)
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

    chunks.push(chunk)
    chunkStarts.push(currentLength)
    currentLength += chunk.length
  }

  function binarySearch(index: number): number {
    let low = first
    let high = chunkStarts.length - 1
    let found = first

    while (low <= high) {
      const mid = (low + high) >> 1
      if (chunkStarts[mid] <= index) {
        found = mid
        low = mid + 1
      } else {
        high = mid - 1
      }
    }

    return found
  }

  function locate(index: number): number {
    // the parser accesses input mostly sequentially, so most lookups hit the
    // chunk that was used last
    if (index >= hintStart && index < hintEnd) {
      return hint
    }

    const count = chunkStarts.length
    let k = hint >= first ? hint : first

    if (chunkStarts[k] <= index) {
      // move forward, unless it takes too many steps
      let steps = 0
      while (k + 1 < count && chunkStarts[k + 1] <= index) {
        k++
        if (++steps > maxHintSteps) {
          k = binarySearch(index)
          break
        }
      }
    } else {
      // move backward, unless it takes too many steps
      let steps = 0
      while (k > first && chunkStarts[k] > index) {
        k--
        if (++steps > maxHintSteps) {
          k = binarySearch(index)
          break
        }
      }
    }

    setHint(k)
    return k
  }

  function setHint(index: number) {
    hint = index
    hintStart = chunkStarts[index]
    hintEnd = hintStart + chunks[index].length
  }

  function flush(position: number) {
    if (position > currentLength || position <= start) {
      return
    }

    // advance past the chunks that are entirely before the new start
    while (first < chunks.length && chunkStarts[first] + chunks[first].length <= position) {
      first++
    }

    // physically drop the flushed chunks in batches: only rebuild once at least
    // half of the array is consumed, which keeps the amortized cost per flushed
    // chunk O(1) while bounding memory to roughly twice the buffered window
    if (first >= minChunksToCompact && first * 2 >= chunks.length) {
      chunks = chunks.slice(first)
      chunkStarts = chunkStarts.slice(first)
      hint = hint >= first ? hint - first : -1
      first = 0
      if (hint < 0) {
        hintStart = 0
        hintEnd = 0
      } else {
        setHint(hint)
      }
    }

    // cut off the part of the first remaining chunk that is before the new start
    if (first < chunks.length && chunkStarts[first] < position) {
      const offsetInChunk = position - chunkStarts[first]
      chunks[first] = chunks[first].slice(offsetInChunk)
      chunkStarts[first] = position
      if (hint === first) {
        setHint(first)
      }
    }

    start = position
  }

  function charAt(index: number): string {
    // the hint covers a valid range, so the bounds check can be skipped there
    if (index >= hintStart && index < hintEnd) {
      return chunks[hint].charAt(index - hintStart)
    }

    ensure(index)

    if (index >= currentLength) {
      // closed, past the end
      return ''
    }

    const k = locate(index)
    return chunks[k].charAt(index - chunkStarts[k])
  }

  function charCodeAt(index: number): number {
    // the hint covers a valid range, so the bounds check can be skipped there
    if (index >= hintStart && index < hintEnd) {
      return chunks[hint].charCodeAt(index - hintStart)
    }

    ensure(index)

    if (index >= currentLength) {
      // closed, past the end
      return Number.NaN
    }

    const k = locate(index)
    return chunks[k].charCodeAt(index - chunkStarts[k])
  }

  function substring(from: number, end: number): string {
    ensure(end - 1) // -1 because end is excluded
    ensure(from)

    const to = Math.min(end, currentLength)
    if (from >= to) {
      return ''
    }

    // most substrings lie within a single chunk
    if (from >= hintStart && to <= hintEnd) {
      return chunks[hint].slice(from - hintStart, to - hintStart)
    }

    const kFirst = locate(from)
    const kLast = locate(to - 1)

    if (kFirst === kLast) {
      return chunks[kFirst].slice(from - chunkStarts[kFirst], to - chunkStarts[kFirst])
    }

    let result = chunks[kFirst].slice(from - chunkStarts[kFirst])
    for (let k = kFirst + 1; k < kLast; k++) {
      result += chunks[k]
    }
    result += chunks[kLast].slice(0, to - chunkStarts[kLast])

    return result
  }

  function length(): number {
    if (!closed) {
      throw new Error('Cannot get length: input is not yet closed')
    }

    return currentLength
  }

  function isEnd(index: number): boolean {
    if (!closed) {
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
    currentBufferSize: () => currentLength - start,
    isEnd,
    close
  }
}

const indexOutOfRangeMessage = 'Index out of range, please configure a larger buffer size'
