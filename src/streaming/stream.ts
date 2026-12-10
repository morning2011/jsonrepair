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

  // StringDecoder buffers incomplete UTF-8 byte sequences at the end of a chunk
  // and prepends them to the next chunk, so a multibyte character can never be
  // corrupted when it is split across two input chunks.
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
        const tail = decoder.end()
        if (tail.length > 0) {
          repair.transform(tail)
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
