import { describe, expect, test } from 'vitest'
import { createOutputBuffer } from './OutputBuffer'

describe('OutputBuffer', () => {
  test('should write chunks into an output buffer', () => {
    const { chunks, buffer } = testOutputBuffer({ chunkSize: 2, bufferSize: 2 })

    buffer.push('0')
    buffer.push('1')
    buffer.push('2')
    expect(chunks).toEqual([])
    buffer.push('3')
    buffer.push('4')
    expect(chunks).toEqual(['01'])
    buffer.push('5')
    expect(chunks).toEqual(['01', '23'])
    buffer.push('6')
    buffer.flush()
    expect(chunks).toEqual(['01', '23', '45', '6'])
  })

  test('should push to the output buffer', () => {
    const { chunks, buffer } = testOutputBuffer()

    buffer.push('test')
    buffer.flush()
    expect(chunks).toEqual(['test'])
  })

  test('should get current length', () => {
    const { buffer } = testOutputBuffer({ chunkSize: 2, bufferSize: 2 })

    buffer.push(':) ')
    expect(buffer.length()).toEqual(3)

    buffer.push('hello world')
    expect(buffer.length()).toEqual(14)
  })

  test('should unshift', () => {
    const { chunks, buffer } = testOutputBuffer()

    buffer.push('hello world')
    buffer.unshift(':) ')
    buffer.flush()
    expect(chunks).toEqual([':) hello world'])
  })

  test('should throw when it cannot unshift', () => {
    const { chunks, buffer } = testOutputBuffer({ chunkSize: 2, bufferSize: 2 })

    buffer.push('hello world')
    expect(() => buffer.unshift(':) ')).toThrow(
      /Cannot unshift: start of the output is already flushed from the buffer/
    )
    buffer.flush()
    expect(chunks).toEqual(['he', 'll', 'o ', 'wo', 'rl', 'd'])
  })

  test('should remove without end', () => {
    const { chunks, buffer } = testOutputBuffer()

    buffer.push('hello world')
    buffer.remove(5)
    buffer.flush()
    expect(chunks).toEqual(['hello'])
  })

  test('should remove with end', () => {
    const { chunks, buffer } = testOutputBuffer()

    buffer.push('how are you doing?')
    buffer.remove(4, 8)
    buffer.flush()
    expect(chunks).toEqual(['how you doing?'])
  })

  test('should not split a UTF-16 surrogate pair across chunks', () => {
    // '😀' is a surrogate pair (high + low). With chunkSize 2 the naive cut
    // would land right between the pair; the complete pair is emitted together
    // instead.
    const { chunks, buffer } = testOutputBuffer({ chunkSize: 2, bufferSize: 2 })

    buffer.push('a😀bcd') // 6 UTF-16 code units: a, high, low, b, c, d
    // the cut at index 2 would sever the pair, so the pair is included in the
    // first chunk; subsequent cuts land on ordinary characters
    expect(chunks).toEqual(['a😀'])
    buffer.flush()
    expect(chunks).toEqual(['a😀', 'bc', 'd'])

    // re-encoding every chunk independently must not produce replacement chars
    const encoded = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk, 'utf8')))
    expect(encoded.toString('utf8')).toBe('a😀bcd')
    expect(encoded.toString('utf8')).not.toContain('�')
  })

  test('should flush a surrogate pair as one unit', () => {
    const { chunks, buffer } = testOutputBuffer({ chunkSize: 1, bufferSize: 1 })

    // even with chunk size 1, a pair is emitted as one complete code point
    buffer.push('😀')
    expect(chunks).toEqual(['😀'])
    buffer.flush()
    expect(chunks).toEqual(['😀'])
    expect(Buffer.from(chunks[0], 'utf8')).toEqual(Buffer.from([0xf0, 0x9f, 0x98, 0x80]))
  })

  test('should keep 3-byte Chinese characters intact across chunks', () => {
    const { chunks, buffer } = testOutputBuffer({ chunkSize: 2, bufferSize: 2 })

    buffer.push('你好世界')
    buffer.flush()

    const encoded = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk, 'utf8')))
    expect(encoded.toString('utf8')).toBe('你好世界')
    expect(encoded.toString('utf8')).not.toContain('�')
  })

  // TODO: TEST stripLastOccurrence: (textToStrip: string, stripRemainingText?: boolean) => void
  // TODO: TEST insertBeforeLastWhitespace: (textToInsert: string) => void
  // TODO: TEST endsWithCommaOrNewline: () => boolean
  // TODO: TEST length: () => number
  // TODO: TEST close: () => void
})

function testOutputBuffer(options?: { chunkSize: number; bufferSize: number }) {
  const chunks: string[] = []
  const buffer = createOutputBuffer({
    write: (chunk) => {
      chunks.push(chunk)
    },
    ...options
  })

  return { chunks, buffer }
}
