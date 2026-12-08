import { describe, expect, test } from 'vitest'
import { createInputBuffer } from './InputBuffer'

describe('InputBuffer', () => {
  test('should read bytes via charAt', () => {
    const { buffer } = testInputBuffer('0123456789')
    buffer.close()

    expect(buffer.charAt(3)).toBe('3')
    expect(buffer.charAt(4)).toBe('4')
    expect(buffer.charAt(6)).toBe('6')
    expect(buffer.charAt(9)).toBe('9')
    expect(buffer.charAt(10)).toBe('')
    expect(buffer.charAt(100)).toBe('')
  })

  test('should throw when using charAt when the index is already flushed', () => {
    const { buffer } = testInputBuffer('0123456789')

    buffer.flush(2)
    expect(() => buffer.charAt(1)).toThrow(
      /Index out of range, please configure a larger buffer size \(index: 1, offset: 2\)/
    )
    expect(buffer.charAt(2)).toBe('2')
  })

  test('should read bytes via charCodeAt', () => {
    const { buffer } = testInputBuffer('0123456789')
    buffer.close()

    expect(buffer.charCodeAt(3)).toBe('3'.charCodeAt(0))
    expect(buffer.charCodeAt(8)).toBe('8'.charCodeAt(0))
    expect(buffer.charCodeAt(12)).toBe(Number.NaN)
  })

  test('should get a substring', () => {
    const { buffer } = testInputBuffer('0123456789')

    expect(buffer.substring(3, 5)).toBe('34')
  })

  test('should get a substring with limited buffer size', () => {
    const { buffer } = testInputBuffer('0123456789')

    expect(buffer.substring(3, 5)).toBe('34')
    buffer.flush(5)
    expect(() => buffer.substring(0, 1)).toThrow(
      /Index out of range, please configure a larger buffer size \(index: 0, offset: 5\)/
    )
    expect(() => buffer.substring(4, 9)).toThrow(
      /Index out of range, please configure a larger buffer size \(index: 4, offset: 5\)/
    )
  })

  test('should get the length', () => {
    const { buffer } = testInputBuffer('0123456789')

    expect(() => buffer.length()).toThrow(/Cannot get length: input is not yet closed/)
    buffer.close()
    expect(buffer.length()).toBe(10)
  })

  test('should get the currentLength', () => {
    const { buffer } = testInputBuffer('')
    expect(buffer.currentLength()).toBe(0)

    buffer.push('0123456789')
    expect(buffer.currentLength()).toBe(10)

    buffer.flush(4)
    expect(buffer.currentLength()).toBe(10)
  })

  test('should flush', () => {
    const { buffer } = testInputBuffer('0123456789')
    expect(buffer.currentBufferSize()).toEqual(10)

    buffer.flush(3)
    expect(buffer.currentBufferSize()).toEqual(7)
  })

  test('should check whether we have reached the end', () => {
    const { buffer } = testInputBuffer('0123456789')
    buffer.close()

    expect(buffer.isEnd(0)).toBe(false)
    expect(buffer.isEnd(2)).toBe(false)
    expect(buffer.isEnd(6)).toBe(false)
    expect(buffer.isEnd(9)).toBe(false)
    expect(buffer.isEnd(10)).toBe(true)
    expect(buffer.isEnd(11)).toBe(true)
  })

  test('should not split a UTF-16 surrogate pair when flushing', () => {
    // 'a😀b' = a, high surrogate, low surrogate, b (indices 0..3).
    // Flushing at position 2 would sever the pair; the flush must keep the
    // high surrogate in the buffer instead.
    const { buffer } = testInputBuffer('a😀b')

    buffer.flush(2)
    expect(buffer.currentBufferSize()).toBe(3) // 😀 (2 units) + b

    // a single charAt yields one code unit; verify the pair itself is intact
    expect(buffer.substring(1, 3)).toBe('😀')
    expect(buffer.charAt(3)).toBe('b')

    // the remaining text re-encodes to valid UTF-8 without replacement chars
    expect(Buffer.from(buffer.substring(1, 4), 'utf8').toString('utf8')).toBe('😀b')
  })

  test('should flush normally when the boundary is not inside a surrogate pair', () => {
    const { buffer } = testInputBuffer('a😀b')

    buffer.flush(1) // cut right before the high surrogate: pair stays intact
    expect(buffer.currentBufferSize()).toBe(3)
    expect(buffer.substring(1, 3)).toBe('😀')

    buffer.flush(3) // cut right after the low surrogate: safe
    expect(buffer.currentBufferSize()).toBe(1)
    expect(buffer.charAt(3)).toBe('b')
  })

  test('should preserve 3-byte Chinese characters through repeated flushes', () => {
    const text = '中文测试'
    const { buffer } = testInputBuffer(text)
    buffer.close()

    // Chinese characters are single UTF-16 units, so flushing per character
    // never severs anything: verify indices stay consistent
    for (let position = 1; position <= text.length; position++) {
      buffer.flush(position)
      expect(buffer.charAt(position)).toBe(text.charAt(position))
    }
  })
})

function testInputBuffer(text: string) {
  const buffer = createInputBuffer()
  buffer.push(text)

  return { buffer }
}
