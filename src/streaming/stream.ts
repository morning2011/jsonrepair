import { Transform } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { jsonrepairCore } from './core.js'

export interface JsonRepairTransformOptions {
  chunkSize?: number
  bufferSize?: number
}

export function jsonrepairTransform(options?: JsonRepairTransformOptions): Transform {
  const repair = jsonrepairCore({
    onData: (chunk) => transform.push(chunk),
    bufferSize: options?.bufferSize,
    chunkSize: options?.chunkSize
  })

  // StringDecoder buffers incomplete UTF-8 byte sequences at chunk boundaries
  // and only emits complete characters, so multibyte characters (Chinese text,
  // emoji, ...) are never replaced with U+FFFD when a byte sequence is split
  // across incoming chunks.
  const decoder = new StringDecoder('utf8')

  const transform = new Transform({
    transform(chunk, _encoding, callback) {
      try {
        repair.transform(decoder.write(chunk))
      } catch (err) {
        this.emit('error', err)
      } finally {
        callback()
      }
    },

    flush(callback) {
      try {
        const remainder = decoder.end()
        if (remainder.length > 0) {
          repair.transform(remainder)
        }

        repair.flush()
      } catch (err) {
        this.emit('error', err)
      } finally {
        callback()
      }
    }
  })

  return transform
}
