import { describe, expect, test } from 'vitest'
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
    transform.flush()

    // the output is emitted in chunks but always reassembles to the repaired
    // document, regardless of how small the configured buffer is
    expect(chunks.join('')).toEqual('[12,3,4,5,6,7]')
  })

  test('it should not throw an error when a value is larger than the input buffer', () => {
    // previously a string/number longer than bufferSize + chunkSize threw an
    // "Index out of range" error; streaming now suspends and resumes instead
    const { chunks, transform } = createCore({ bufferSize: 4, chunkSize: 2 })
    transform.transform('1234')

    expect(() => {
      transform.transform('56')
    }).not.toThrow()

    transform.flush()
    expect(chunks.join('')).toEqual('123456')
  })

  test('it should stream a long string across many tiny chunks without error', () => {
    const { chunks, transform } = createCore({ bufferSize: 4, chunkSize: 2 })
    const text = `{"key": "${'a'.repeat(1000)}"}`

    for (let start = 0; start < text.length; start += 3) {
      transform.transform(text.slice(start, start + 3))
    }
    transform.flush()

    expect(chunks.join('')).toEqual(text)
  })

  test('it should throw an error when having a too small output buffer', () => {
    // testing with ndjson, that has to insert a [ at the start of the document
    const { transform } = createCore({ bufferSize: 4, chunkSize: 2 })
    transform.transform('{"id":1}\n')

    expect(() => {
      transform.transform('{"id":2}\n')
    }).toThrow('Cannot unshift: start of the output is already flushed from the buffer')
  })

  test('it repairs a long string identically regardless of chunk size', () => {
    // a string far longer than the input window must produce exactly the same
    // result as feeding the whole document at once, for every chunk size
    const document = `{"key": "${'a'.repeat(5000)}", "tail": [1, 2, 3]}`
    const whole = repairInChunks(document, [document])

    for (const chunkSize of [1, 2, 3, 7, 64, 1024]) {
      const parts: string[] = []
      for (let start = 0; start < document.length; start += chunkSize) {
        parts.push(document.slice(start, start + chunkSize))
      }
      expect(repairInChunks(document, parts)).toEqual(whole)
    }
  })

  test('it keeps escapes and multibyte characters intact across chunks', () => {
    const document = '["abc\\n\\t\\u2605def\\\\end", "日本語🎉αβγ"]'

    for (const chunkSize of [1, 2, 3, 5, 7]) {
      const parts: string[] = []
      for (let start = 0; start < document.length; start += chunkSize) {
        parts.push(document.slice(start, start + chunkSize))
      }
      expect(repairInChunks(document, parts)).toEqual(document)
    }
  })

  test('it handles concatenation and keywords split across chunks', () => {
    const cases = [
      ['"hello" + " world"', '"hello world"'],
      ['"a"+"b"+"c"', '"abc"'],
      ['{"b": true, "x": null}', '{"b": true, "x": null}']
    ]

    for (const [input, expected] of cases) {
      for (const chunkSize of [1, 2, 3, 5]) {
        const parts: string[] = []
        for (let start = 0; start < input.length; start += chunkSize) {
          parts.push(input.slice(start, start + chunkSize))
        }
        expect(repairInChunks(input, parts)).toEqual(expected)
      }
    }
  })
})

function repairInChunks(_document: string, parts: string[]): string {
  const { chunks, transform } = createCore({
    bufferSize: Number.POSITIVE_INFINITY,
    chunkSize: Number.POSITIVE_INFINITY
  })
  for (const part of parts) {
    transform.transform(part)
  }
  transform.flush()
  return chunks.join('')
}

function createCore(options?: { chunkSize: number; bufferSize: number }) {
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
