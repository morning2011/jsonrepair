import { JSONRepairError } from '../utils/JSONRepairError.js'
import {
  isControlCharacter,
  isDelimiter,
  isDigit,
  isDoubleQuote,
  isDoubleQuoteEntity,
  isDoubleQuoteLike,
  isFunctionNameChar,
  isFunctionNameCharStart,
  isHex,
  isQuote,
  isSingleQuote,
  isSingleQuoteEntity,
  isSingleQuoteLike,
  isSpecialWhitespace,
  isStartOfValue,
  isUnquotedStringDelimiter,
  isValidStringCharacter,
  isWhitespace,
  isWhitespaceExceptNewline,
  matchHtmlEntity,
  maxHtmlEntityLength,
  regexUrlChar,
  regexUrlStart
} from '../utils/stringUtils.js'
import { createInputBuffer } from './buffer/InputBuffer.js'
import { createOutputBuffer } from './buffer/OutputBuffer.js'
import { Caret, createStack, StackType } from './stack.js'

const controlCharacters: { [key: string]: string } = {
  '\b': '\\b',
  '\f': '\\f',
  '\n': '\\n',
  '\r': '\\r',
  '\t': '\\t'
}

// map with all escape characters
const escapeCharacters: { [key: string]: string } = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t'
  // note that \u is handled separately in parseString()
}

export interface JsonRepairCoreOptions {
  onData: (chunk: string) => void
  chunkSize?: number
  bufferSize?: number
}

export interface JsonRepairCore {
  transform: (chunk: string) => void
  flush: () => void
}

export function jsonrepairCore({
  onData,
  bufferSize = 65536,
  chunkSize = 65536
}: JsonRepairCoreOptions): JsonRepairCore {
  const input = createInputBuffer()

  let i = 0
  let iFlushed = 0
  const stack = createStack()

  // State of a string that spans multiple input chunks. While active, every
  // call to transform() resumes this string instead of dispatching via the
  // value/key stack (which has no notion of a value still being parsed).
  let stringState: StringParseState | null = null

  // When non-null, parsing is parked at the buffered edge waiting for more
  // input. The reason records what must be retried first on the next chunk:
  //  - 'string': a quote/entity opener or in-progress string needs more bytes
  //  - 'number': a partial number may be extended by the next chunk
  //  - 'key':    an object key has not started arriving yet
  // While parked, no fall-through repair parser may run.
  let parked: 'string' | 'number' | 'key' | 'value' | null = null

  const output = createOutputBuffer({
    write: onData,
    bufferSize,
    chunkSize
  })

  function isInputClosed(): boolean {
    return input.isClosed()
  }

  /**
   * True only when `index` is at the genuine end of the whole document
   * (input closed and nothing more buffered). Reaching the buffered edge while
   * more chunks may arrive is NOT an end, so parsers suspend instead of
   * applying end-of-input repairs.
   */
  function isRealEnd(index: number): boolean {
    return input.isEnd(index) && isInputClosed()
  }

  /**
   * True when the parse position has reached the buffered edge while more
   * chunks may still arrive. End-of-input repairs must not run in this state.
   */
  function awaitingInput(): boolean {
    return input.isEnd(i) && !isInputClosed()
  }

  function flushInputBuffer() {
    // Release input that the parser has fully consumed, keeping at least
    // bufferSize + chunkSize of lookahead behind the current parse position
    // `i`, and never flushing past `i` itself. The clamp at `i` is essential:
    // a suspended string parks `i` at the buffered edge, and everything from
    // its opening quote onward must remain readable for embedded-quote and
    // missing-quote repair heuristics.
    const target = Math.min(i - bufferSize - chunkSize, i)

    while (iFlushed < target) {
      iFlushed += chunkSize
      if (iFlushed > target) {
        iFlushed = target
      }
      input.flush(iFlushed)
    }
  }

  /**
   * Run one parse step. Returns false when no further progress can be made
   * with the currently buffered input (a string is suspended waiting for more
   * chunks, or the stack has nothing to parse), true otherwise.
   */
  function step(): boolean {
    if (stringState !== null) {
      const result = continueString()
      if (result === 'suspended') {
        // wait for more input; the active stringState guarantees the next
        // call resumes this string instead of dispatching another parser
        return false
      }

      return true
    }

    if (parked === 'string') {
      // parked on a split opening entity or a quote whose content is not yet
      // buffered: retry parseString first, which clears `parked` once the
      // opener is resolvable
      const result = parseString()
      if (parked !== null || result === 'suspended') {
        return false
      }

      // it resolved into a string ('done'), or turned out not to be one
      // ('none') in which case fall through to the normal parser dispatch
      if (result === 'done') {
        return true
      }

      return parse()
    }

    if (parked === 'number' || parked === 'value' || parked === 'key') {
      if (awaitingInput()) {
        // still waiting for more bytes to extend the parked value/key
        return false
      }

      // input has closed (or advanced past the edge): unpark and let the
      // normal parser finalize it
      parked = null
    }

    const result = parse()

    // any parking set during this parse step ends the loop for this chunk
    if (parked !== null) {
      return false
    }

    return result
  }

  function transform(chunk: string) {
    input.push(chunk)

    // Parse as much as the buffered input allows. A value that needs more
    // input than is available suspends itself (stringState set, or a parked
    // number/entity flag) and step() returns false, then resumes first on the
    // next chunk; no other parser ever touches its unread suffix. Fully
    // consumed input is flushed after every step so a window already full at
    // the chunk start keeps draining, keeping the retained window bounded.
    while (step()) {
      flushInputBuffer()
    }

    flushInputBuffer()
  }

  function flush() {
    input.close()

    while (step()) {
      // loop until there is nothing more to process
    }

    output.flush()
  }

  function parse(): boolean {
    parseWhitespaceAndSkipComments()

    const result = parseByStack()

    // If a string just suspended mid-parse, no fall-through repair may run on
    // its unread suffix: signal "no progress possible until more input".
    if (stringState !== null || parked !== null) {
      return false
    }

    return result
  }

  function parseByStack(): boolean {
    switch (stack.type) {
      case StackType.object: {
        switch (stack.caret) {
          case Caret.beforeKey: {
            if (skipEllipsis()) {
              return true
            }
            if (parseObjectKey() || stringState !== null || parked !== null) {
              // a suspended key string (stringState set) or any parked parser
              // must stop here; no further repair branch may touch its suffix
              return true
            }
            return (
              parseUnexpectedColon() || parseRepairTrailingComma() || parseRepairObjectEndOrComma()
            )
          }
          case Caret.afterKey:
            return parseKeyColon()
          case Caret.beforeValue:
            if (parseValue() || stringState !== null || parked !== null) {
              return true
            }
            // not enough input to decide the value yet: wait for the next chunk
            if (awaitingInput()) {
              return false
            }
            return parseRepairMissingObjectValue()
          case Caret.afterValue:
            return parseObjectComma() || parseObjectEnd() || parseRepairObjectEndOrComma()
          default:
            return false
        }
      }

      case StackType.array: {
        switch (stack.caret) {
          case Caret.beforeValue:
            if (skipEllipsis()) {
              return true
            }
            if (parseValue() || stringState !== null || parked !== null) {
              return true
            }
            if (awaitingInput()) {
              return false
            }
            return parseRepairTrailingComma() || parseRepairArrayEnd()
          case Caret.afterValue:
            return (
              parseArrayComma() ||
              parseArrayEnd() ||
              parseRepairMissingComma() ||
              parseRepairArrayEnd()
            )
          default:
            return false
        }
      }

      case StackType.ndJson: {
        switch (stack.caret) {
          case Caret.beforeValue:
            return (
              parseValue() || stringState !== null || parked !== null || parseRepairTrailingComma()
            )
          case Caret.afterValue:
            return parseArrayComma() || parseRepairMissingComma() || parseRepairNdJsonEnd()
          default:
            return false
        }
      }

      case StackType.functionCall: {
        switch (stack.caret) {
          case Caret.beforeValue:
            return parseValue() || stringState !== null || parked !== null
          case Caret.afterValue:
            return parseFunctionCallEnd()
          default:
            return false
        }
      }

      case StackType.root: {
        switch (stack.caret) {
          case Caret.beforeValue:
            return parseRootStart()
          case Caret.afterValue:
            return parseRootEnd()
          default:
            return false
        }
      }

      default:
        return false
    }
  }

  function parseValue(): boolean {
    // At the buffered edge with the input still open, the first character of
    // the value may not have arrived yet (possibly after skipped whitespace):
    // park instead of letting any end-of-input repair run. Resumes on the
    // next chunk once the value's first character is buffered.
    if (awaitingInput()) {
      parked = 'value'
      return false
    }

    const stringResult = parseString()
    if (stringResult === 'suspended') {
      // bubble suspension up to the transform/flush loop; stringState holds it
      return true
    }
    if (stringResult === 'done') {
      return true
    }

    const objectOrArray = parseObjectStart() || parseArrayStart()
    if (objectOrArray) {
      return true
    }

    const wasNumber = parseNumber()
    if (parked === 'number') {
      // a partial number is parked at the buffered edge: step() ends the parse
      // loop once this dispatch unwinds
      return false
    }
    if (wasNumber) {
      return true
    }

    if (parseKeywords()) {
      return true
    }

    return parseRepairUnquotedString() || parseRepairRegex()
  }

  function parseObjectStart(): boolean {
    if (parseCharacter('{')) {
      parseWhitespaceAndSkipComments()

      skipEllipsis()

      if (skipCharacter(',')) {
        parseWhitespaceAndSkipComments()
      }

      if (parseCharacter('}')) {
        return stack.update(Caret.afterValue)
      }

      return stack.push(StackType.object, Caret.beforeKey)
    }

    return false
  }

  function parseArrayStart(): boolean {
    if (parseCharacter('[')) {
      parseWhitespaceAndSkipComments()

      skipEllipsis()

      if (skipCharacter(',')) {
        parseWhitespaceAndSkipComments()
      }

      if (parseCharacter(']')) {
        return stack.update(Caret.afterValue)
      }

      return stack.push(StackType.array, Caret.beforeValue)
    }

    return false
  }

  function parseRepairUnquotedString(): boolean {
    let j = i

    if (isFunctionNameCharStart(input.charAt(j))) {
      while (!input.isEnd(j) && isFunctionNameChar(input.charAt(j))) {
        j++
      }

      // The identifier runs right up to the buffered edge while more input may
      // extend it (a split keyword, function name, or unquoted string): park
      // instead of emitting a partial symbol.
      if (input.isEnd(j) && !isInputClosed()) {
        parked = 'value'
        return false
      }

      let k = j
      while (isWhitespace(input, k)) {
        k++
      }

      if (input.charAt(k) === '(') {
        // repair a MongoDB function call like NumberLong("2")
        // repair a JSONP function call like callback({...});
        k++
        i = k
        return stack.push(StackType.functionCall, Caret.beforeValue)
      }
    }

    j = findNextDelimiter(false, j)
    if (j !== null) {
      // The delimiter scan ran to the buffered edge without finding a
      // terminator while more input may arrive: park instead of emitting a
      // truncated unquoted string.
      if (input.isEnd(j) && !isInputClosed()) {
        parked = 'value'
        return false
      }

      // test start of an url like "https://..." (this would be parsed as a comment)
      if (input.charAt(j - 1) === ':' && regexUrlStart.test(input.substring(i, j + 2))) {
        while (!input.isEnd(j) && regexUrlChar.test(input.charAt(j))) {
          j++
        }
      }

      const symbol = input.substring(i, j)
      i = j

      output.push(symbol === 'undefined' ? 'null' : JSON.stringify(symbol))

      if (input.charAt(i) === '"') {
        // we had a missing start quote, but now we encountered the end quote, so we can skip that one
        i++
      }

      return stack.update(Caret.afterValue)
    }

    return false
  }

  function parseRepairRegex() {
    if (input.charAt(i) === '/') {
      const start = i
      i++

      while (!input.isEnd(i) && (input.charAt(i) !== '/' || input.charAt(i - 1) === '\\')) {
        i++
      }
      i++

      output.push(JSON.stringify(input.substring(start, i)))

      return stack.update(Caret.afterValue)
    }
  }

  function parseRepairMissingObjectValue(): boolean {
    // repair missing object value
    output.push('null')
    return stack.update(Caret.afterValue)
  }

  function parseRepairTrailingComma(): boolean {
    // repair trailing comma
    if (output.endsWithIgnoringWhitespace(',')) {
      output.stripLastOccurrence(',')
      return stack.update(Caret.afterValue)
    }

    return false
  }

  function parseUnexpectedColon(): boolean {
    if (input.charAt(i) === ':') {
      throwObjectKeyExpected()
    }

    return false
  }

  function parseUnexpectedEnd(): boolean {
    if (input.isEnd(i)) {
      throwUnexpectedEnd()
    } else {
      throwUnexpectedCharacter()
    }

    return false
  }

  function parseObjectKey(): boolean {
    // At the buffered edge the key has not arrived yet (or is only partially
    // buffered): suspend instead of applying missing-key / object-end repairs,
    // which would corrupt the object once the next chunk arrives.
    if (awaitingInput()) {
      parked = 'key'
      return false
    }

    const stringResult = parseString()
    if (stringResult === 'suspended') {
      // The key string (or its split opening entity) needs more input. Stop
      // the whole parse dispatch so no object-end/colon repair can run; the
      // caret stays at beforeKey and parsing resumes on the next chunk.
      return false
    }

    if (stringResult === 'done') {
      // completeString already advanced the caret to afterKey
      return true
    }

    if (parseUnquotedKey()) {
      // unquoted keys cannot suspend; read the colon through the shared path
      stack.update(Caret.afterKey)
      return parseKeyColon()
    }

    return false
  }

  /**
   * Read the colon following an object key (possibly after whitespace), or
   * repair a missing/truncated colon. Runs from Caret.afterKey.
   */
  function parseKeyColon(): boolean {
    parseWhitespaceAndSkipComments()

    if (parseCharacter(':')) {
      // expect a value after the :
      return stack.update(Caret.beforeValue)
    }

    if (isRealEnd(i) || isStartOfValue(input.charAt(i))) {
      // repair missing colon
      output.insertBeforeLastWhitespace(':')
      return stack.update(Caret.beforeValue)
    }

    throwColonExpected()
  }

  function parseObjectComma(): boolean {
    if (parseCharacter(',')) {
      return stack.update(Caret.beforeKey)
    }

    return false
  }

  function parseObjectEnd(): boolean {
    if (parseCharacter('}')) {
      return stack.pop()
    }

    return false
  }

  function parseRepairObjectEndOrComma(): boolean {
    // repair missing object end and trailing comma
    if (input.charAt(i) === '{') {
      output.stripLastOccurrence(',')
      output.insertBeforeLastWhitespace('}')
      return stack.pop()
    }

    // repair missing comma
    if (!input.isEnd(i) && isStartOfValue(input.charAt(i))) {
      output.insertBeforeLastWhitespace(',')
      return stack.update(Caret.beforeKey)
    }

    // At the buffered edge with more input arriving, the closing brace (or a
    // comma) has not been seen yet: do not assume the object is incomplete.
    // Park; step() stops the parse loop and resumes on the next chunk.
    if (awaitingInput()) {
      parked = 'value'
      return false
    }

    // repair missing closing brace
    output.insertBeforeLastWhitespace('}')
    return stack.pop()
  }

  function parseArrayComma(): boolean {
    if (parseCharacter(',')) {
      return stack.update(Caret.beforeValue)
    }

    return false
  }

  function parseArrayEnd(): boolean {
    if (parseCharacter(']')) {
      return stack.pop()
    }

    return false
  }

  function parseRepairMissingComma(): boolean {
    // repair missing comma
    if (!input.isEnd(i) && isStartOfValue(input.charAt(i))) {
      output.insertBeforeLastWhitespace(',')
      return stack.update(Caret.beforeValue)
    }

    return false
  }

  function parseRepairArrayEnd(): boolean {
    // At the buffered edge with more input arriving, the closing bracket (or a
    // comma) has not been seen yet: do not assume the array is incomplete.
    // Park and resume on the next chunk.
    if (awaitingInput()) {
      parked = 'value'
      return false
    }

    // repair missing closing bracket
    output.insertBeforeLastWhitespace(']')
    return stack.pop()
  }

  function parseRepairNdJsonEnd(): boolean {
    if (input.isEnd(i)) {
      output.push('\n]')
      return stack.pop()
    }

    throwUnexpectedEnd()
    return false // just to make TS happy
  }

  function parseFunctionCallEnd(): true {
    if (skipCharacter(')')) {
      skipCharacter(';')
    }

    return stack.pop()
  }

  function parseRootStart(): boolean {
    parseMarkdownCodeBlock(['```', '[```', '{```'])

    if (parseValue() || parked !== null) {
      // a parked number/entity waits for more input; do not treat it as an
      // unexpected end
      return true
    }

    return parseUnexpectedEnd()
  }

  function parseRootEnd(): boolean {
    parseMarkdownCodeBlock(['```', '```]', '```}'])

    const parsedComma = parseCharacter(',')
    parseWhitespaceAndSkipComments()

    if (
      isStartOfValue(input.charAt(i)) &&
      (output.endsWithIgnoringWhitespace(',') || output.endsWithIgnoringWhitespace('\n'))
    ) {
      // start of a new value after end of the root level object: looks like
      // newline delimited JSON -> turn into a root level array
      if (!parsedComma) {
        // repair missing comma
        output.insertBeforeLastWhitespace(',')
      }

      output.unshift('[\n')

      return stack.push(StackType.ndJson, Caret.beforeValue)
    }

    if (parsedComma) {
      // repair: remove trailing comma
      output.stripLastOccurrence(',')

      return stack.update(Caret.afterValue)
    }

    // repair redundant end braces and brackets
    while (input.charAt(i) === '}' || input.charAt(i) === ']') {
      i++
      parseWhitespaceAndSkipComments()
    }

    if (!input.isEnd(i)) {
      throwUnexpectedCharacter()
    }

    return false
  }

  function parseWhitespaceAndSkipComments(skipNewline = true): boolean {
    const start = i

    let changed = parseWhitespace(skipNewline)
    do {
      changed = parseComment()
      if (changed) {
        changed = parseWhitespace(skipNewline)
      }
    } while (changed)

    return i > start
  }

  function parseWhitespace(skipNewline: boolean): boolean {
    const _isWhiteSpace = skipNewline ? isWhitespace : isWhitespaceExceptNewline
    let whitespace = ''

    while (true) {
      if (_isWhiteSpace(input, i)) {
        whitespace += input.charAt(i)
        i++
      } else if (isSpecialWhitespace(input, i)) {
        // repair special whitespace
        whitespace += ' '
        i++
      } else {
        break
      }
    }

    if (whitespace.length > 0) {
      output.push(whitespace)
      return true
    }

    return false
  }

  function parseComment(): boolean {
    // find a block comment '/* ... */'
    if (input.charAt(i) === '/' && input.charAt(i + 1) === '*') {
      // repair block comment by skipping it
      while (!input.isEnd(i) && !atEndOfBlockComment(i)) {
        i++
      }
      i += 2

      return true
    }

    // find a line comment '// ...'
    if (input.charAt(i) === '/' && input.charAt(i + 1) === '/') {
      // repair line comment by skipping it
      while (!input.isEnd(i) && input.charAt(i) !== '\n') {
        i++
      }

      return true
    }

    return false
  }

  function parseMarkdownCodeBlock(blocks: string[]): boolean {
    // find and skip over a Markdown fenced code block:
    //     ``` ... ```
    // or
    //     ```json ... ```
    if (skipMarkdownCodeBlock(blocks)) {
      if (isFunctionNameCharStart(input.charAt(i))) {
        // strip the optional language specifier like "json"
        while (!input.isEnd(i) && isFunctionNameChar(input.charAt(i))) {
          i++
        }
      }

      parseWhitespaceAndSkipComments()

      return true
    }

    return false
  }

  function skipMarkdownCodeBlock(blocks: string[]): boolean {
    for (const block of blocks) {
      const end = i + block.length
      if (input.substring(i, end) === block) {
        i = end
        return true
      }
    }

    return false
  }

  function parseCharacter(char: string): boolean {
    if (input.charAt(i) === char) {
      output.push(input.charAt(i))
      i++
      return true
    }

    return false
  }

  function skipCharacter(char: string): boolean {
    if (input.charAt(i) === char) {
      i++
      return true
    }

    return false
  }

  function skipEscapeCharacter(): boolean {
    return skipCharacter('\\')
  }

  /**
   * Skip ellipsis like "[1,2,3,...]" or "[1,2,3,...,9]" or "[...,7,8,9]"
   * or a similar construct in objects.
   */
  function skipEllipsis(): boolean {
    parseWhitespaceAndSkipComments()

    if (input.charAt(i) === '.' && input.charAt(i + 1) === '.' && input.charAt(i + 2) === '.') {
      // repair: remove the ellipsis (three dots) and optionally a comma
      i += 3
      parseWhitespaceAndSkipComments()
      skipCharacter(',')

      return true
    }

    return false
  }

  /**
   * Read a small window of buffered input at the given index to detect an HTML
   * entity, clamped so it never reads past the buffered input.
   */
  function htmlEntityWindow(at: number): string {
    const max = Math.min(at + maxHtmlEntityLength, input.currentLength())
    return at < max ? input.substring(at, max) : ''
  } /**
   * Mutable state of a string that is being streamed across multiple chunks.
   * It captures everything the parser needs to resume at the exact code unit
   * where the previous chunk ended, so strings of arbitrary length work with
   * arbitrarily small input chunks.
   */
  interface StringParseState {
    // absolute input index at which the string started (including its opening quote)
    iBefore: number
    // output position of the opening quote emitted for this string
    oBefore: number
    // predicate recognizing the matching end quote
    isEndQuote: (char: string) => boolean
    // true when the string was opened by an HTML entity like &quot;
    openedByEntity: boolean
    // the entity (e.g. &quot;) that opened the string, if any
    openEntity: ReturnType<typeof matchHtmlEntity>
    // number of input code units consumed by the opening quote/entity
    openLength: number
    // true when the whole string was preceded by a backslash that must be skipped
    skipEscapeChars: boolean
    // repair mode: stop the string at the first unquoted-string delimiter
    stopAtDelimiter: boolean
    // repair mode: stop the string at this absolute input index
    stopAtIndex: number
    // running count of unclosed brackets inside the string (), [], {}
    bracketBalance: BracketBalance
    // true once input.close() was observed while parsing this string
    atEndOfInput: boolean
    // whether this string is an object key: on completion the caret stays at
    // beforeKey so the colon is read, instead of advancing to afterValue
    isObjectKey: boolean
  }

  interface BracketBalance {
    '(': number
    '[': number
    '{': number
  }

  function createBracketBalance(): BracketBalance {
    return { '(': 0, '[': 0, '{': 0 }
  }

  /**
   * Whether the absolute input index is still present in the retained input
   * window. Rewinding repair heuristics are only possible while this is true.
   */
  function isRetained(index: number): boolean {
    return index >= input.offset()
  }

  /**
   * Finalize a string that has reached its end quote. Clears the suspended
   * state and advances the stack - but only for a value string. A key string
   * leaves the caret at beforeKey so parseObjectKey continues by reading the
   * colon (or repairing a missing one).
   */
  function completeString(state: StringParseState) {
    stringState = null

    if (state.isObjectKey) {
      // the key string finished (possibly across chunks); move to the point
      // where the colon is read, via the dispatch loop
      stack.update(Caret.afterKey)
    } else {
      stack.update(Caret.afterValue)
    }
  }

  /**
   * Parse a string enclosed by double quotes "...". Can contain escaped quotes.
   * Repair strings enclosed in single quotes or special quotes, strings opened
   * by HTML entities, and escaped strings.
   *
   * The parser is resumable: a string longer than the input window suspends at
   * a safe boundary and is continued by `continueString` when more input
   * arrives. The emitted output is identical to repairing the whole document
   * at once for both valid JSON and the supported repair cases.
   */
  /**
   * Outcome of attempting to parse a string:
   * - 'done': the string completed and the stack was advanced
   * - 'suspended': the string spans the input window and is paused; its state
   *   is held in `stringState` and parsing must resume before anything else
   * - 'none': the input at `i` does not start a string
   */
  type StringParseResult = 'done' | 'suspended' | 'none'

  function parseString(): StringParseResult {
    const startIndex = i
    const skipEscapeChars = input.charAt(i) === '\\'
    if (skipEscapeChars) {
      // repair: remove the first escape character
      i++

      if (!isQuote(input.charAt(i))) {
        throwUnexpectedCharacter()
      }
    }

    // a string can be opened by a quote character, or by an HTML entity that
    // decodes to a quote (like &quot;) when repairing HTML-encoded JSON
    const openEntity = input.charAt(i) === '&' ? matchHtmlEntity(htmlEntityWindow(i)) : null
    const openedByEntity = isDoubleQuoteEntity(openEntity) || isSingleQuoteEntity(openEntity)

    if (!openedByEntity && input.charAt(i) === '&' && !isInputClosed()) {
      // an '&' that is not yet a complete entity may be the start of a
      // split-across-chunks opening entity: wait for more input instead of
      // falling through to unquoted-key/value repair
      parked = 'string'
      return 'suspended'
    }

    if (parked === 'string') {
      parked = null
    }

    if (!(isQuote(input.charAt(i)) || openedByEntity)) {
      return 'none'
    }

    // A quote whose content has not been buffered yet cannot be safely parsed:
    // the very next character decides whether this is an empty string, an
    // embedded quote, or the start of content. Park until more input arrives
    // (or the input closes, in which case this is a missing end quote).
    if (input.isEnd(i + 1) && !isInputClosed()) {
      parked = 'string'
      return 'suspended'
    }

    if (parked === 'string') {
      parked = null
    }
    // double quotes are correct JSON,
    // single quotes come from JavaScript for example, we assume it will have a correct single end quote too
    // otherwise, we will match any double-quote-like start with a double-quote-like end,
    // or any single-quote-like start with a single-quote-like end
    const isEndQuote = isDoubleQuote(input.charAt(i))
      ? isDoubleQuote
      : isSingleQuote(input.charAt(i))
        ? isSingleQuote
        : isSingleQuoteLike(input.charAt(i))
          ? isSingleQuoteLike
          : isDoubleQuoteLike

    const openLength = openedByEntity && openEntity ? openEntity.length : 1

    const state: StringParseState = {
      iBefore: startIndex,
      oBefore: output.length(),
      isEndQuote,
      openedByEntity,
      openEntity,
      openLength,
      skipEscapeChars,
      stopAtDelimiter: false,
      stopAtIndex: -1,
      bracketBalance: createBracketBalance(),
      atEndOfInput: false,
      isObjectKey: stack.type === StackType.object && stack.caret === Caret.beforeKey
    }

    output.push('"')
    // when opened by an entity, skip past the whole entity; otherwise skip the quote
    i += openLength

    stringState = state
    return continueString()
  }

  /**
   * Resume (or run to completion) the currently active string.
   * Returns 'done' when the string completed and the stack moved on, or
   * 'suspended' when more input is required.
   */
  function continueString(): StringParseResult {
    const state = stringState
    if (state === null) {
      return 'none'
    }

    const limit = input.currentLength()

    while (true) {
      if (i >= limit) {
        // Reached the end of the currently buffered input. Only treat this as
        // the real end of the document once the input is closed; otherwise
        // suspend and resume at the same position when more chunks arrive.
        // All lookaheads used below are boundary-safe: charAt/substring return
        // the available fragment, so bounded constructs (entities, \uXXXX)
        // simply wait until their remaining bytes have been buffered.
        if (input.isEnd(i) && isInputClosed()) {
          state.atEndOfInput = true
        } else {
          return 'suspended'
        }
      }

      if (state.atEndOfInput && input.isEnd(i)) {
        // end of text, we have a missing quote somewhere
        handleEndOfInput(state)
        return 'done'
      }

      if (i === state.stopAtIndex) {
        // use the stop index detected in an earlier iteration, and repair end quote
        output.insertBeforeLastWhitespace('"')
        completeString(state)
        return 'done'
      }

      // inside an entity-opened string a '&' is an entity; it is the end quote
      // when it decodes to the opening quote
      const entity =
        state.openedByEntity && input.charAt(i) === '&'
          ? matchHtmlEntity(htmlEntityWindow(i))
          : null
      const isEnd =
        entity && state.openEntity
          ? entity.char === state.openEntity.char
          : state.isEndQuote(input.charAt(i))

      if (isEnd) {
        const endResult = handleEndQuote(state, entity)
        if (endResult === 'done') {
          return 'done'
        }
        if (endResult === 'suspended') {
          return 'suspended'
        }

        // the quote was an embedded quote, continue scanning the string
        continue
      }

      if (state.stopAtDelimiter && isUnquotedStringDelimiter(input.charAt(i))) {
        handleStopAtDelimiter(state)
        return 'done'
      }

      if (entity) {
        handleEntityContent(entity)
      } else if (input.charAt(i) === '\\') {
        const escapeResult = handleEscape(state)
        if (escapeResult === 'done') {
          return 'done'
        }
        if (escapeResult === 'suspended') {
          return 'suspended'
        }
      } else {
        if (handleRegularCharacter(state)) {
          return 'done'
        }
      }

      if (state.skipEscapeChars) {
        // repair: skipped escape character (nothing to do)
        skipEscapeCharacter()
      }
    }
  }

  /**
   * Handle reaching the real end of the input while inside a string.
   * Mirrors the end-of-text branch of the non-streaming parseString.
   */
  function handleEndOfInput(state: StringParseState) {
    const iPrev = prevNonWhitespaceIndex(i - 1)
    if (!state.stopAtDelimiter && isRetained(state.iBefore) && isDelimiter(input.charAt(iPrev))) {
      // if the text ends with a delimiter, like ["hello], the missing end
      // quote should be inserted before this delimiter: reparse the string in
      // stop-at-delimiter mode instead. Only possible while the string start
      // is still inside the retained input window.
      rewindString(state, true)
      return
    }

    // repair missing quote
    output.insertBeforeLastWhitespace('"')
    completeString(state)
  }

  /**
   * Handle a candidate end quote.
   * - 'done': the string completed (or was rewound into a repair mode that
   *   keeps `stringState` active, in which case the outer loop keeps driving it)
   * - 'suspended': more input is required before the quote can be decided
   * - 'none': the quote is embedded and scanning the string continues
   */
  function handleEndQuote(
    state: StringParseState,
    entity: ReturnType<typeof matchHtmlEntity>
  ): StringParseResult {
    const iQuote = i
    const oQuote = output.length()

    // When the opening quote itself sits at (or past) the buffered edge we
    // cannot even consume it yet: wait for more input.
    if (iQuote >= input.currentLength() && !isInputClosed()) {
      return 'suspended'
    }

    output.push('"')
    i += entity ? entity.length : 1

    parseWhitespaceAndSkipComments(false)

    // String concatenation "a" + "b": when a '+' follows this closing quote,
    // the quote is only an intermediate boundary. Handle the whole "+ \""
    // boundary here so the merged string keeps exactly one surrounding quote
    // pair regardless of how many parts are chained.
    if (input.charAt(i) === '+') {
      return handleConcatBoundary(state, iQuote, oQuote)
    }

    // The character following the quote (and skipped whitespace) decides
    // whether this is a real end quote or an embedded one. If we have reached
    // the buffered edge and the input is still open, that context is not yet
    // known: suspend and fully roll back every output byte this decision
    // tentatively emitted (the end quote and any trailing whitespace), so the
    // decision re-runs cleanly on the next chunk without duplicate quotes.
    if (input.isEnd(i) && !isInputClosed()) {
      i = iQuote
      output.truncateTo(oQuote)
      return 'suspended'
    }

    if (
      state.stopAtDelimiter ||
      isRealEnd(i) ||
      (isDelimiter(input.charAt(i)) &&
        // only count the brackets inside the string when actually needed,
        // i.e. when the quote is directly followed by a closing bracket
        !isInsideUnclosedBracketBalance(state.bracketBalance, input.charAt(i))) ||
      (isQuote(input.charAt(i)) && !nextQuoteIsEndQuote(i)) ||
      isDigit(input.charAt(i))
    ) {
      // The quote is followed by the end of the text, a delimiter, or a next value
      // so the quote is indeed the end of the string
      const concatResult = consumeConcatenation()
      if (concatResult === 'suspended') {
        // a concatenated part waits for more input; the same state resumes
        return 'suspended'
      }
      if (concatResult === 'merged') {
        // the next concatenation part's opener was consumed: keep scanning this
        // same string; its end quote will re-run the concatenation logic
        return 'none'
      }

      completeString(state)
      return 'done'
    }

    if (input.charAt(i) === '\\') {
      throwUnexpectedCharacter()
    }

    const iPrevChar = prevNonWhitespaceIndex(iQuote - 1)
    const prevChar = input.charAt(iPrevChar)

    if (prevChar === ',') {
      // A comma followed by a quote, like '{"a":"b,c,"d":"e"}'. We assume that
      // the quote is a start quote and that the end quote should have been
      // located right before the comma but is missing.
      if (isRetained(state.iBefore) && isRetained(iPrevChar)) {
        rewindString(state, false, iPrevChar)
        return 'none'
      }

      // the string start already left the input window: apply the equivalent
      // repair without rewinding - escape the embedded quote and continue.
      output.remove(oQuote)
      i = iQuote + (entity ? entity.length : 1)
      output.insertAt(oQuote, '\\')
      return 'none'
    }

    if (isDelimiter(prevChar)) {
      // This is not the right end quote: it is preceded by a delimiter and NOT
      // followed by one, so an end quote is missing. Parse on in
      // stop-at-delimiter mode.
      if (isRetained(state.iBefore)) {
        rewindString(state, true)
        return 'none'
      }

      // forward-only equivalent once rewinding is no longer possible
      output.remove(oQuote)
      i = iQuote + (entity ? entity.length : 1)
      output.insertAt(oQuote, '\\')
      state.stopAtDelimiter = true
      return 'none'
    }

    // revert to right after the quote but before any whitespace, and continue parsing the string
    output.remove(oQuote + 1)
    i = iQuote + (entity ? entity.length : 1)

    // repair unescaped quote
    output.insertAt(oQuote, '\\')
    return 'none'
  }

  /**
   * Rewind the current string to its opening position (output and input index)
   * and restart it in a repair mode. Only valid while the whole string is still
   * retained in the input and output windows.
   */
  function rewindString(state: StringParseState, stopAtDelimiter: boolean, stopAtIndex = -1) {
    if (state.oBefore < output.offset()) {
      throw new Error('Cannot rewind: start of the output is already flushed from the buffer')
    }

    i = state.iBefore
    output.remove(state.oBefore)

    // re-emit the opening quote and skip past it, as during the initial parse
    output.push('"')
    i += state.openLength

    state.stopAtDelimiter = stopAtDelimiter
    state.stopAtIndex = stopAtIndex
    state.bracketBalance = createBracketBalance()
  }

  /**
   * Stop-at-delimiter repair branch: insert the missing end quote at the first
   * delimiter (with a special carve-out for urls that would look like comments).
   */
  function handleStopAtDelimiter(state: StringParseState) {
    // test start of an url like "https://..." (this would be parsed as a comment)
    if (
      input.charAt(i - 1) === ':' &&
      isRetained(state.iBefore) &&
      regexUrlStart.test(input.substring(state.iBefore + 1, i + 2))
    ) {
      while (!input.isEnd(i) && regexUrlChar.test(input.charAt(i))) {
        output.push(input.charAt(i))
        i++
      }
    }

    // repair missing quote
    output.insertBeforeLastWhitespace('"')

    const concatResult = consumeConcatenation()
    if (concatResult === 'suspended') {
      // a concatenated part waits for more input; the same state resumes
      return
    }
    if (concatResult === 'merged') {
      // continue scanning the merged part within the same string
      return
    }

    completeString(state)
  }

  /**
   * Decode an HTML entity encountered as string content.
   */
  function handleEntityContent(entity: NonNullable<ReturnType<typeof matchHtmlEntity>>) {
    const char = entity.char
    if (char === '"') {
      // repair unescaped double quote
      output.push('\\"')
    } else if (isControlCharacter(char)) {
      output.push(controlCharacters[char])
    } else {
      output.push(char)
    }
    i += entity.length
  }

  /**
   * Handle a backslash escape.
   * - 'done': the truncated-unicode end-of-input repair completed the string
   * - 'suspended': the escape is split across chunks and needs more input
   * - 'continue': the escape was handled normally and scanning should proceed
   */
  function handleEscape(state: StringParseState): 'done' | 'suspended' | 'continue' {
    // The character after the backslash decides the escape; if it has not been
    // buffered yet (escape split across chunks), park at the backslash and
    // resume unchanged when the next chunk arrives.
    if (input.isEnd(i + 1) && !isInputClosed()) {
      return 'suspended'
    }

    const char = input.charAt(i + 1)
    const escapeChar = escapeCharacters[char]
    if (escapeChar !== undefined) {
      output.push(input.substring(i, i + 2))
      i += 2
    } else if (char === 'u') {
      let j = 2
      while (j < 6 && isHex(input.charAt(i + j))) {
        j++
      }

      if (j === 6) {
        output.push(input.substring(i, i + 6))
        i += 6
      } else if (isRealEnd(i + j)) {
        // repair invalid or truncated unicode char at the end of the text
        // by removing the unicode char and ending the string here
        i += j
        output.insertBeforeLastWhitespace('"')
        completeString(state)
        return 'done'
      } else if (input.isEnd(i + j)) {
        // the \uXXXX escape is split across chunks: park at the backslash and
        // re-evaluate once the remaining hex digits have been buffered
        return 'suspended'
      } else {
        throwInvalidUnicodeCharacter()
      }
    } else if (char === '\n') {
      // repair a backslash escaped newline (like in Bash scripts)
      output.push('\\n')
      i += 2
    } else {
      // repair invalid escape character: remove it
      output.push(char)
      i += 2
    }

    return 'continue'
  }

  /**
   * Handle a regular (non-escaped) content character, including batching of
   * long plain runs so that a large string does not pay per-character function
   * call costs. Returns true when parsing must stop, false to continue.
   */
  function handleRegularCharacter(state: StringParseState): boolean {
    const char = input.charAt(i)

    if (char === '"' && input.charAt(i - 1) !== '\\') {
      // repair unescaped double quote (only reachable for non-double-quote strings)
      output.push(`\\${char}`)
      i++
      return false
    }

    if (isControlCharacter(char)) {
      // unescaped control character
      output.push(controlCharacters[char])
      i++
      return false
    }

    if (!isValidStringCharacter(char)) {
      throwInvalidCharacter(char)
    }

    // batch the longest run of plain, non-special characters up to the safe
    // boundary; stop before anything that needs a decision (quote, backslash,
    // entity ampersand, control char, delimiter in stop mode)
    const runEnd = findPlainRunEnd(state, i)
    if (runEnd > i) {
      output.push(input.substring(i, runEnd))
      i = runEnd
    } else {
      output.push(char)
      i++
    }

    return false
  }

  /**
   * Find the end of a run of ordinary string content starting at `start`,
   * never crossing the safe lookahead boundary or a character requiring
   * special handling.
   */
  function findPlainRunEnd(state: StringParseState, start: number): number {
    let j = start
    const limit = input.currentLength()

    while (j < limit) {
      // a repair stop index always wins: do not batch past it
      if (state.stopAtIndex !== -1 && j >= state.stopAtIndex) {
        break
      }

      const code = input.charCodeAt(j)
      if (code === 34 /* " */ || code === 92 /* \ */ || code === 38 /* & */) {
        break
      }

      // the matching end quote (single quote, special quote, ...) always ends
      // the plain run so the end-quote decision logic can handle it
      if (state.isEndQuote(input.charAt(j))) {
        break
      }

      if (code < 0x20) {
        // control character (including newline, tab, ...): needs escaping
        break
      }

      if (state.stopAtDelimiter && isUnquotedStringDelimiter(input.charAt(j))) {
        break
      }

      // track unclosed brackets for the end-quote validation heuristic
      trackBracket(state.bracketBalance, code)

      j++
    }

    return j
  }

  function trackBracket(balance: BracketBalance, code: number) {
    switch (code) {
      case 40: // (
        balance['(']++
        break
      case 41: // )
        balance['(']--
        break
      case 91: // [
        balance['[']++
        break
      case 93: // ]
        balance['[']--
        break
      case 123: // {
        balance['{']++
        break
      case 125: // }
        balance['{']--
        break
      default:
        break
    }
  }

  function isInsideUnclosedBracketBalance(balance: BracketBalance, closeChar: string): boolean {
    switch (closeChar) {
      case ')':
        return balance['('] > 0
      case ']':
        return balance['['] > 0
      case '}':
        return balance['{'] > 0
      default:
        return false
    }
  }

  /**
   * Repair concatenated strings like "hello" + "world" into "helloworld",
   * operating within the single active `state`.
   * - 'suspended': a following part's opening quote is not buffered yet
   * - 'merged': a following part's opener was consumed and the string loop
   *   must keep scanning its content
   * - 'done': no (more) concatenation; the string can be finalized
   */
  function consumeConcatenation(): 'done' | 'suspended' | 'merged' {
    parseWhitespaceAndSkipComments()

    while (input.charAt(i) === '+') {
      // the next part's first character may not have arrived yet
      if (awaitingInput()) {
        return 'suspended'
      }

      const plusPosition = i
      i++
      parseWhitespaceAndSkipComments()

      // The next part's opening quote may be split across chunks: rewind to the
      // '+' and park instead of treating the missing quote as "not followed by
      // a string". Re-running on the next chunk re-consumes the '+' cleanly.
      if (awaitingInput()) {
        i = plusPosition
        return 'suspended'
      }

      if (isQuote(input.charAt(i))) {
        // Position-independently remove the most recently emitted closing
        // quote: safe across many parts because it always targets the trailing
        // quote of the current merged result.
        output.stripLastOccurrence('"', true)
        // consume the next part's opening quote and merge it into this string
        i += 1
        // the merged part continues until its own end quote, which the main
        // string loop will detect and re-enter this function via handleEndQuote
        return 'merged'
      }

      // a '+' not followed by another string: drop the '+' and move the
      // already-emitted closing quote in front of any trailing whitespace so
      // the result matches a normal terminated string (no trailing space)
      if (output.endsWithIgnoringWhitespace('"')) {
        output.stripLastOccurrence('"', true)
        output.insertBeforeLastWhitespace('"')
      }
      return 'done'
    }

    return 'done'
  }

  /**
   * Handle a closing quote followed by a concatenation '+' (already positioned
   * at the '+' with the just-pushed end quote at output length `oQuote`).
   * Removes the intermediate end quote, consumes the '+' and the next part's
   * opening quote, and continues scanning the same string. Parks
   * ('suspended') when any part of the boundary is split across chunks,
   * rewinding both input and output so it re-runs without duplicate quotes.
   */
  function handleConcatBoundary(
    state: StringParseState,
    iQuote: number,
    oQuote: number
  ): StringParseResult {
    i++
    parseWhitespaceAndSkipComments()

    // the next part's opening quote may not be buffered yet: fully rewind and
    // park; handleEndQuote re-emits the end quote on resume and calls us again
    if (awaitingInput()) {
      i = iQuote
      output.truncateTo(oQuote)
      return 'suspended'
    }

    if (!isQuote(input.charAt(i))) {
      // '+' not followed by a string: the closing quote handleEndQuote pushed
      // already terminates this string, so simply finalize it
      completeString(state)
      return 'done'
    }

    // remove the intermediate closing quote, then consume the next opener and
    // merge that part's content into this same string
    output.truncateTo(oQuote)
    i += 1
    return 'none'
  }

  /**
   * Parse a number like 2.4 or 2.4e6
   */
  function parseNumber(): boolean {
    const start = i

    // If the number starts right at the buffered edge while more input may
    // arrive, wait: the next chunk could continue the number with digits, a
    // dot, or an exponent, changing how it must be emitted.
    if (awaitingInput()) {
      parked = 'number'
      return false
    }

    let num = ''
    let invalid = false

    if (input.charAt(i) === '-') {
      num += input.charAt(i)
      i++

      if (!isDigit(input.charAt(i)) && atEndOfNumber()) {
        num += '0'
      }
    }

    if (input.charAt(i) === '0' && isDigit(input.charAt(i + 1))) {
      // the number has leading zeros like "00123" or "001.23"
      invalid = true
    }

    while (isDigit(input.charAt(i))) {
      num += input.charAt(i)
      i++
    }

    if (input.charAt(i) === '.') {
      if (num === '' || num === '-') {
        // repair missing leading zero before dot
        num += '0'
      }

      num += input.charAt(i)
      i++

      if (!isDigit(input.charAt(i))) {
        // repair a truncated number like "2." into "2.0"
        num += '0'
      }

      while (isDigit(input.charAt(i))) {
        num += input.charAt(i)
        i++
      }
    }

    if (i > start) {
      if (input.charAt(i) === 'e' || input.charAt(i) === 'E') {
        if (num === '-') {
          invalid = true
        }

        num += input.charAt(i)
        i++

        if (input.charAt(i) === '-' || input.charAt(i) === '+') {
          num += input.charAt(i)
          i++
        }

        if (!isDigit(input.charAt(i))) {
          // repair a truncated number like "2e" into "2e0"
          num += '0'
        }

        while (isDigit(input.charAt(i))) {
          num += input.charAt(i)
          i++
        }
      }

      // Reaching the buffered edge while more input may arrive: the next chunk
      // could extend the number with more digits, a '.', or an exponent, so
      // park instead of emitting. No other parser runs while the flag is set,
      // and flush() finalizes the number once the input is closed.
      if (awaitingInput()) {
        parked = 'number'
        i = start
        return false
      }

      // if we're not at the end of the number by this point, allow this to be parsed as another type
      if (!atEndOfNumber()) {
        i = start
        return false
      }

      output.push(invalid ? `"${input.substring(start, i)}"` : num)
      return stack.update(Caret.afterValue)
    }

    return false
  }

  /**
   * Parse keywords true, false, null
   * Repair Python keywords True, False, None
   */
  function parseKeywords(): boolean {
    return (
      parseKeyword('true', 'true') ||
      parseKeyword('false', 'false') ||
      parseKeyword('null', 'null') ||
      // repair Python keywords True, False, None
      parseKeyword('True', 'true') ||
      parseKeyword('False', 'false') ||
      parseKeyword('None', 'null')
    )
  }

  function parseKeyword(name: string, value: string): boolean {
    if (
      input.substring(i, i + name.length) === name &&
      !isFunctionNameChar(input.charAt(i + name.length))
    ) {
      output.push(value)
      i += name.length
      return stack.update(Caret.afterValue)
    }

    return false
  }

  function parseUnquotedKey(): boolean {
    let end = findNextDelimiter(true, i)

    if (end !== null) {
      // first, go back to prevent getting trailing whitespaces in the string
      while (isWhitespace(input, end - 1) && end > i) {
        end--
      }

      const symbol = input.substring(i, end)
      output.push(JSON.stringify(symbol))
      i = end

      if (input.charAt(i) === '"') {
        // we had a missing start quote, but now we encountered the end quote, so we can skip that one
        i++
      }

      return stack.update(Caret.afterValue) // we do not have a state Caret.afterKey, therefore we use afterValue here
    }

    return false
  }

  function findNextDelimiter(isKey: boolean, start: number): number | null {
    // note that the symbol can end with whitespaces: we stop at the next delimiter
    // also, note that we allow strings to contain a slash / in order to support repairing regular expressions
    let j = start
    while (
      !input.isEnd(j) &&
      !isUnquotedStringDelimiter(input.charAt(j)) &&
      !isQuote(input.charAt(j)) &&
      (!isKey || input.charAt(j) !== ':')
    ) {
      j++
    }

    return j > i ? j : null
  }

  function prevNonWhitespaceIndex(start: number): number {
    let prev = start

    while (prev > 0 && isWhitespace(input, prev)) {
      prev--
    }

    return prev
  }

  function nextQuoteIsEndQuote(index: number): boolean {
    // precondition: input.charAt(index) is a quote. Peek past it: if nothing meaningful
    // follows, that quote is the true end and this one is embedded (e.g. `"The TV is 72""`)
    let next = index + 1
    while (!input.isEnd(next) && isWhitespace(input, next)) {
      next++
    }

    // only a closed, fully-buffered end counts: while streaming, suspend and
    // re-evaluate once the following chunk arrives
    return isRealEnd(next) || isDelimiter(input.charAt(next))
  }

  function atEndOfNumber() {
    return input.isEnd(i) || isDelimiter(input.charAt(i)) || isWhitespace(input, i)
  }

  function throwInvalidCharacter(char: string) {
    throw new JSONRepairError(`Invalid character ${JSON.stringify(char)}`, i)
  }

  function throwUnexpectedCharacter() {
    throw new JSONRepairError(`Unexpected character ${JSON.stringify(input.charAt(i))}`, i)
  }

  function throwUnexpectedEnd() {
    throw new JSONRepairError('Unexpected end of json string', i)
  }

  function throwObjectKeyExpected() {
    throw new JSONRepairError('Object key expected', i)
  }

  function throwColonExpected() {
    throw new JSONRepairError('Colon expected', i)
  }

  function throwInvalidUnicodeCharacter() {
    const chars = input.substring(i, i + 6)
    throw new JSONRepairError(`Invalid unicode character "${chars}"`, i)
  }

  function atEndOfBlockComment(i: number) {
    return input.charAt(i) === '*' && input.charAt(i + 1) === '/'
  }

  return {
    transform,
    flush
  }
}
