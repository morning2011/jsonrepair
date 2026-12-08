import { Readable, type Transform } from 'node:stream'
import { describe, expect, test } from 'vitest'
import { jsonrepairCore } from './core'
import { jsonrepairTransform } from './stream'

// text with multibyte UTF-8 sequences (Chinese = 3 bytes) and code points
// outside the Basic Multilingual Plane (emoji = 4 bytes, surrogate pairs in
// UTF-16), plus an emoji ZWJ sequence and mixed ASCII text
const unicodeText = JSON.stringify({
  zh: '你好，世界！中文测试。',
  emoji: '😀🎉💩',
  zwj: '👨‍👩‍👧‍👦',
  mix: 'Hello 世界 🚀 done'
})

describe('stream', () => {
  test('should create and pipe a jsonrepair transform', async () => {
    const input = new Readable()
    input.push("{name: 'John'}")
    input.push(null)

    const output = input.pipe(jsonrepairTransform())
    const result = await streamToChunks(output)
    expect(result).toEqual(['{"name": "John"}'])
  })

  test('should configure chunk size', async () => {
    const input = new Readable()
    input.push("{name: 'John'}")
    input.push(null)

    const output = input.pipe(jsonrepairTransform({ chunkSize: 4 }))
    const result = await streamToChunks(output)
    expect(result).toEqual(['{"na', 'me":', ' "Jo', 'hn"}'])
  })

  test('should configure buffer size, should throw error', async () => {
    return new Promise<void>((resolve) => {
      const input = new Readable()
      input.push("{name: 'John',      }")
      input.push(null)

      const output = input.pipe(jsonrepairTransform({ chunkSize: 4, bufferSize: 2 }))
      input.on('error', (err) => {
        console.log('Error', err)
      })

      streamToChunks(output)
        .then(() => {
          throw new Error('Should not succeed')
        })
        .catch((err) => {
          expect(err.toString()).toEqual(
            'Error: Cannot insert: start of the output is already flushed from the buffer'
          )
          resolve()
        })
    })
  })

  test('should preserve multibyte characters for every input byte chunk size', async () => {
    // split the UTF-8 encoded input at every possible byte boundary, including
    // boundaries that cut right through a multibyte sequence
    const expected = Buffer.from(repairOneShot(unicodeText), 'utf8')

    for (let inputChunkBytes = 1; inputChunkBytes <= 7; inputChunkBytes++) {
      const result = await runThroughStream(unicodeText, inputChunkBytes, 65536, 65536)
      expect(result.equals(expected), `input chunk size ${inputChunkBytes} bytes`).toBe(true)
    }
  })

  test('should preserve multibyte characters for every output chunk size', async () => {
    // every output chunk size from 1 upward forces cuts through 3-byte Chinese
    // characters and through UTF-16 surrogate pairs of emoji
    const expected = Buffer.from(repairOneShot(unicodeText), 'utf8')

    for (let outputChunkSize = 1; outputChunkSize <= 8; outputChunkSize++) {
      const result = await runThroughStream(unicodeText, 3, outputChunkSize, 65536)
      expect(result.equals(expected), `output chunk size ${outputChunkSize}`).toBe(true)
    }
  })

  test('should be byte-identical to one-shot repair for all chunk combinations', async () => {
    const expected = Buffer.from(repairOneShot(unicodeText), 'utf8')

    for (let inputChunkBytes = 1; inputChunkBytes <= 5; inputChunkBytes++) {
      for (let outputChunkSize = 1; outputChunkSize <= 9; outputChunkSize++) {
        const result = await runThroughStream(unicodeText, inputChunkBytes, outputChunkSize, 65536)

        expect(
          result.equals(expected),
          `input ${inputChunkBytes}B / output ${outputChunkSize} chars`
        ).toBe(true)
        expect(result.toString('utf8')).not.toContain('�')
      }
    }
  })

  test('should preserve multibyte characters across many small flushes', async () => {
    // a long document forces the internal input buffer to be flushed many
    // times, so flush boundaries must also keep surrogate pairs intact
    const document = JSON.stringify(
      Array.from({ length: 2000 }, (_value, index) => ({
        id: index,
        zh: '中文测试数据',
        emoji: '😀🎉'
      }))
    )

    const expected = Buffer.from(repairOneShot(document), 'utf8')
    const result = await runThroughStream(document, 17, 19, 64)

    expect(result.equals(expected)).toBe(true)
    expect(result.toString('utf8')).not.toContain('�')
  })

  test('should handle string input chunks written directly to the stream', async () => {
    // when a string is written to a Transform the default decoder still
    // delivers Buffers, but verify the repaired text is untouched
    const result = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = []
      const transform = jsonrepairTransform({ chunkSize: 3 })
      transform.on('data', (chunk) => chunks.push(chunk as Buffer))
      transform.on('error', reject)
      transform.on('end', () => resolve(Buffer.concat(chunks)))

      transform.write(unicodeText)
      transform.end()
    })

    expect(result.toString('utf8')).toBe(repairOneShot(unicodeText))
  })
})

function repairOneShot(text: string): string {
  const chunks: string[] = []
  const core = jsonrepairCore({ onData: (chunk) => chunks.push(chunk) })
  core.transform(text)
  core.flush()
  return chunks.join('')
}

function runThroughStream(
  text: string,
  inputChunkBytes: number,
  outputChunkSize: number,
  bufferSize: number
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(text, 'utf8')
    const input = new Readable({ read() {} })
    const output = input.pipe(jsonrepairTransform({ chunkSize: outputChunkSize, bufferSize }))
    const chunks: Buffer[] = []

    output.on('data', (chunk) => chunks.push(chunk as Buffer))
    output.on('error', reject)
    output.on('end', () => resolve(Buffer.concat(chunks)))

    for (let i = 0; i < encoded.length; i += inputChunkBytes) {
      input.push(encoded.subarray(i, i + inputChunkBytes))
    }
    input.push(null)
  })
}

function streamToChunks(stream: Transform): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const chunks: string[] = []

    stream.on('data', (chunk) => chunks.push(chunk.toString()))
    stream.on('error', (err) => reject(err))
    stream.on('end', () => resolve(chunks))
  })
}
