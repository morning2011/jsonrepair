import { describe, expect, test } from 'vitest'
import { jsonrepair } from '../index.js'
import { jsonrepairCore } from './core'

describe('core', () => {
  test('it should transform input in chunks', () => {
    const { chunks, transform } = createCore({ bufferSize: 4, chunkSize: 2 })

    transform.transform('[1')
    transform.transform('2,')
    transform.transform('3,')
    transform.transform('4,')
    transform.transform('5,')
    transform.transform('6,')
    transform.transform('7,')
    transform.transform(']')

    // The framer coalesces the newline-free input until it is complete;
    // delivery happens on flush, but the emitted chunk boundaries stay
    // deterministic fixed-size slices of the repaired document.
    expect(chunks).toEqual([])

    transform.flush()
    expect(chunks).toEqual(['[1', '2,', '3,', '4,', '5,', '6,', '7]'])
    expect(chunks.join('')).toBe('[12,3,4,5,6,7]')
    expect(chunks.join('')).toBe(jsonrepair('[12,3,4,5,6,7,]'))
  })

  test('it should handle a long input split into arbitrarily small chunks', () => {
    // Previously a token longer than the configured buffer threw
    // "Index out of range"; the framer now reassembles complete records.
    const text = `["${'a'.repeat(100_000)}"]`
    const expected = jsonrepair(text)

    for (const chunkSize of [1, 2, 3, 7, 64, 4096]) {
      const { chunks, transform } = createCore({ bufferSize: 4, chunkSize: 2 })
      for (let i = 0; i < text.length; i += chunkSize) {
        transform.transform(text.slice(i, i + chunkSize))
      }
      transform.flush()
      expect(chunks.join('')).toBe(expected)
      expect(chunks.length).toBeGreaterThan(0)
    }
  })

  test('it should repair NDJSON when the first record exceeds the output window', () => {
    // Regression test for the reported failure: after the first (large) NDJSON
    // record had already been repaired beyond the output window, switching the
    // stream into a root array used to throw
    // "Cannot unshift: start of the output is already flushed from the buffer".
    const firstRecord = JSON.stringify({ id: 1, pad: 'x'.repeat(200_000) })
    const text = `${firstRecord}\n{"id":2}\n{"id":3}\n`
    const expected = jsonrepair(text)

    const scenarios: Array<[number, { chunkSize?: number; bufferSize?: number }]> = [
      [4096, {}],
      [65536, {}],
      [1, { bufferSize: 4, chunkSize: 2 }],
      [17, { bufferSize: 16, chunkSize: 4 }]
    ]

    for (const [chunkSize, options] of scenarios) {
      const { chunks, transform } = createCore(options)
      for (let i = 0; i < text.length; i += chunkSize) {
        transform.transform(text.slice(i, i + chunkSize))
      }
      transform.flush()
      const output = chunks.join('')
      expect(output).toBe(expected)
      expect(output.startsWith('[\n')).toBe(true)
      expect(output.endsWith('\n]')).toBe(true)
    }
  })

  test('it should repair NDJSON with many records and varying record sizes under random chunking', () => {
    const records: string[] = []
    for (let k = 0; k < 50; k++) {
      const size = k % 7 === 0 ? 50_000 : 20
      records.push(JSON.stringify({ id: k, pad: 'y'.repeat(size), name: `r${k}` }))
    }
    const text = `${records.join('\n')}\n`
    const expected = jsonrepair(text)

    // deterministic pseudo-random chunk boundaries
    let seed = 12345
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed
    }

    for (let round = 0; round < 5; round++) {
      const { chunks, transform } = createCore({})
      let i = 0
      while (i < text.length) {
        const size = 1 + Math.floor(rand() * 3000)
        transform.transform(text.slice(i, i + size))
        i += size
      }
      transform.flush()
      expect(chunks.join('')).toBe(expected)
    }
  })

  test('it should respect the configured output chunk size', () => {
    const { chunks, transform } = createCore({ bufferSize: 65536, chunkSize: 4 })
    transform.transform('[1,2,3,4,5]')
    transform.flush()
    expect(chunks.join('')).toBe('[1,2,3,4,5]')
    expect(chunks.slice(0, -1).every((chunk) => chunk.length === 4)).toBe(true)
    expect(chunks.every((chunk) => chunk.length <= 4)).toBe(true)
  })
})

function createCore(options?: { chunkSize?: number; bufferSize?: number }) {
  const chunks: string[] = []
  const transform = jsonrepairCore({
    bufferSize: options?.bufferSize,
    chunkSize: options?.chunkSize,
    onData: (chunk) => {
      chunks.push(chunk)
    }
  })

  return { chunks, transform }
}
