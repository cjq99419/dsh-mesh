/**
 * Streaming normalizer that rewrites local `file://` Markdown links and images
 * into angle-bracketed filesystem paths accepted by DSH's Markdown renderer.
 *
 * External drivers such as Antigravity emit `[label](file:///abs/path)` links
 * by default, while DSH treats URL-scheme destinations as external links rather
 * than sidebar-previewable local files.
 *
 * @module @deepseek-ai/dsh-harness-runtime/file-links
 */

const FILE_PREFIX = 'file://'
const ANGLE_FILE_PREFIX = '<file://'
const MAX_DEST_LEN = 4096

const LOCAL_FILE_URI = /^file:\/\/(?:localhost)?(\/.*)$/i
const WINDOWS_DRIVE_PREFIX = /^\/([a-zA-Z])(?::|%3[aA])(\/.*)$/
const INLINE_QUOTED_TITLE = /^(.+?)([ \t]+(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'))$/

/**
 * Convert a local `file://` URI into an angle-bracketed filesystem path.
 * Preserves percent-encoding so DSH's Markdown file-link parser decodes once,
 * keeps `#L...` and `:line` suffixes intact, and normalizes Windows drive paths.
 *
 * @param raw - candidate destination starting with `file://`.
 * @returns angle-bracketed local path destination, or `undefined` when non-local or unsupported.
 */
function rewriteLocalFileUrl(raw: string): string | undefined {
  const match = LOCAL_FILE_URI.exec(raw)
  if (match === null) return undefined
  const rest = match[1]
  if (rest === undefined) return undefined
  const hash = rest.indexOf('#')
  let pathPart = hash < 0 ? rest : rest.slice(0, hash)
  const fragment = hash < 0 ? '' : rest.slice(hash)
  if (pathPart.includes('?')) return undefined
  const winDrive = WINDOWS_DRIVE_PREFIX.exec(pathPart)
  if (winDrive !== null) {
    pathPart = `${winDrive[1]}:${winDrive[2]}`
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(pathPart)
  } catch (_malformedEscape: unknown) {
    // Malformed percent escapes cannot identify a local file path.
    return undefined
  }
  if (decoded.length === 0 || decoded === '/' || /^[a-zA-Z]:\/$/.test(decoded)) return undefined
  if (/[\u0000-\u001f\u007f]/.test(decoded)) return undefined
  const safe = `${pathPart}${fragment}`.replace(/</g, '%3C').replace(/>/g, '%3E')
  return `<${safe}>`
}

function rewriteInlineDestination(buffered: string): string {
  const trimmedEnd = buffered.replace(/[ \t]+$/, '')
  const trailingWs = buffered.slice(trimmedEnd.length)
  const titled = INLINE_QUOTED_TITLE.exec(trimmedEnd)
  if (titled !== null && titled[1] !== undefined && titled[2] !== undefined) {
    const rewritten = rewriteLocalFileUrl(titled[1])
    if (rewritten !== undefined) return `${rewritten}${titled[2]}${trailingWs}`
  }
  const rewritten = rewriteLocalFileUrl(trimmedEnd)
  return rewritten === undefined ? buffered : `${rewritten}${trailingWs}`
}

type LineState = 'indent' | 'closing-tail' | 'ref-label' | 'body'
type LinkState = 'none' | 'after-bracket' | 'after-open' | 'prefix' | 'dest-bracket' | 'dest-inline' | 'dest-ref'

/**
 * Stateful streaming normalizer that rewrites local `file://` Markdown links,
 * images, and reference definitions while skipping fenced and inline code.
 */
export class MarkdownFileLinkNormalizer {
  private fence: { char: '`' | '~'; length: number } | undefined = undefined
  private inlineCodeTicks = 0
  private pendingBacktickFence = 0
  private escaped = false
  private lineState: LineState = 'indent'
  private lineIndent = 0
  private lineBlank = true
  private wasRefLabel = false
  private runChar: '`' | '~' | '' = ''
  private runBuffer = ''
  private linkState: LinkState = 'none'
  private linkKind: 'inline' | 'ref' = 'inline'
  private destBuffer = ''
  private parenDepth = 0

  /**
   * Consume the next text chunk and return the normalized prefix safe to emit.
   *
   * @param chunk - raw assistant text delta.
   * @returns normalized text ready for immediate emission.
   */
  push(chunk: string): string {
    if (chunk === '') return ''
    let out = ''
    for (let i = 0; i < chunk.length; i++) {
      out += this.step(chunk.charAt(i))
    }
    return out
  }

  /**
   * Finalize the current text block and release any buffered trailing characters.
   *
   * @returns remaining text at block completion.
   */
  flush(): string {
    let out = ''
    if (this.runBuffer !== '') {
      out += this.runBuffer
      this.runBuffer = ''
      this.runChar = ''
    }
    if (this.linkState === 'dest-ref' && this.destBuffer !== '') {
      out += rewriteLocalFileUrl(this.destBuffer) ?? this.destBuffer
      this.destBuffer = ''
      this.linkState = 'none'
    } else if (this.destBuffer !== '') {
      out += this.destBuffer
      this.destBuffer = ''
      this.linkState = 'none'
    }
    return out
  }

  private step(ch: string): string {
    let out = ''

    // Continue an active backtick or line-start tilde run before interpreting the next character.
    if (this.runChar !== '') {
      if (ch === this.runChar) {
        this.runBuffer += ch
        return ''
      }
      out += this.finishRun()
    }

    // Handle active link-destination lookahead (only active outside code).
    if (this.linkState !== 'none') {
      const handled = this.stepLink(ch)
      if (handled !== undefined) return out + handled
      // Link state aborted and returned control; fall through to process `ch` normally.
    }

    // Handle characters inside a fenced code block (emitted verbatim).
    if (this.fence !== undefined) {
      return out + this.stepInFence(ch)
    }

    // Newline handling outside fenced code blocks.
    if (ch === '\n') {
      if (this.pendingBacktickFence > 0) {
        this.fence = { char: '`', length: this.pendingBacktickFence }
        this.pendingBacktickFence = 0
        this.inlineCodeTicks = 0
      } else if (this.lineBlank) {
        this.inlineCodeTicks = 0
      }
      this.escaped = false
      this.lineState = 'indent'
      this.lineIndent = 0
      this.lineBlank = true
      this.wasRefLabel = false
      return out + ch
    }

    if (ch === '\r') {
      return out + ch
    }

    // Inside inline code span: backticks may close it; everything else passes verbatim.
    if (this.inlineCodeTicks > 0) {
      this.lineBlank = false
      if (ch === '`') {
        this.runChar = '`'
        this.runBuffer = '`'
        return out
      }
      return out + ch
    }

    // Outside code: handle backslash escapes for ASCII punctuation.
    if (this.escaped) {
      this.escaped = false
      this.lineBlank = false
      if (this.lineState === 'indent') this.lineState = 'body'
      return out + ch
    }

    if (ch === '\\') {
      this.escaped = true
      this.lineBlank = false
      if (this.lineState === 'indent') this.lineState = 'body'
      return out + ch
    }

    // Track 0–3 leading spaces at line start for fences and reference definitions.
    if (this.lineState === 'indent') {
      if (ch === ' ' && this.lineIndent < 3) {
        this.lineIndent += 1
        return out + ch
      }
      if (ch === '`' || ch === '~') {
        this.runChar = ch
        this.runBuffer = ch
        return out
      }
      if (ch === '[') {
        this.lineState = 'ref-label'
        this.lineBlank = false
        return out + ch
      }
      if (ch !== ' ' && ch !== '\t') {
        this.lineBlank = false
      }
      this.lineState = 'body'
      return out + ch
    }

    if (ch !== ' ' && ch !== '\t') {
      this.lineBlank = false
    }

    if (ch === '`') {
      this.runChar = '`'
      this.runBuffer = '`'
      this.lineState = 'body'
      return out
    }

    if (ch === ']') {
      this.wasRefLabel = this.lineState === 'ref-label'
      this.lineState = 'body'
      this.linkState = 'after-bracket'
      return out + ch
    }

    if (this.lineState === 'ref-label' && ch === '[') {
      this.lineState = 'body'
    }

    return out + ch
  }

  private stepInFence(ch: string): string {
    if (ch === '\n') {
      if (this.lineState === 'closing-tail') {
        this.fence = undefined
      }
      this.lineState = 'indent'
      this.lineIndent = 0
      this.lineBlank = true
      return ch
    }
    if (ch === '\r') return ch
    if (this.lineState === 'closing-tail') {
      if (ch !== ' ' && ch !== '\t') {
        this.lineState = 'body'
      }
      return ch
    }
    if (this.lineState === 'indent') {
      if (ch === ' ' && this.lineIndent < 3) {
        this.lineIndent += 1
        return ch
      }
      if (ch === this.fence?.char) {
        this.runChar = ch
        this.runBuffer = ch
        return ''
      }
      this.lineState = 'body'
      return ch
    }
    return ch
  }

  private finishRun(): string {
    const raw = this.runBuffer
    const char = this.runChar
    const length = raw.length
    this.runBuffer = ''
    this.runChar = ''

    if (this.fence !== undefined) {
      if (this.lineState === 'indent' && char === this.fence.char && length >= this.fence.length) {
        this.lineState = 'closing-tail'
      } else {
        this.lineState = 'body'
      }
      return raw
    }

    if (this.inlineCodeTicks > 0) {
      if (this.pendingBacktickFence > 0) {
        this.pendingBacktickFence = 0
      }
      if (char === '`' && length === this.inlineCodeTicks) {
        this.inlineCodeTicks = 0
      }
      return raw
    }

    if (this.lineState === 'indent') {
      this.lineBlank = false
      this.lineState = 'body'
      if (char === '~') {
        if (length >= 3) {
          this.fence = { char: '~', length }
        }
        return raw
      }
      if (length >= 3) {
        this.pendingBacktickFence = length
        this.inlineCodeTicks = length
        return raw
      }
      this.inlineCodeTicks = length
      return raw
    }

    if (char === '`') {
      this.lineBlank = false
      this.inlineCodeTicks = length
    }
    return raw
  }

  private stepLink(ch: string): string | undefined {
    switch (this.linkState) {
      case 'after-bracket': {
        if (ch === '(') {
          this.linkState = 'after-open'
          this.linkKind = 'inline'
          this.wasRefLabel = false
          return ch
        }
        if (ch === ':' && this.wasRefLabel) {
          this.linkState = 'after-open'
          this.linkKind = 'ref'
          this.wasRefLabel = false
          return ch
        }
        this.linkState = 'none'
        this.wasRefLabel = false
        return undefined
      }
      case 'after-open': {
        if (ch === ' ' || ch === '\t') {
          return ch
        }
        if (ch === '<' || ch === 'f' || ch === 'F') {
          this.linkState = 'prefix'
          this.destBuffer = ch
          return ''
        }
        this.linkState = 'none'
        return undefined
      }
      case 'prefix': {
        const next = this.destBuffer + ch
        const target = next.startsWith('<') ? ANGLE_FILE_PREFIX : FILE_PREFIX
        if (target.startsWith(next.toLowerCase())) {
          this.destBuffer = next
          if (next.length === target.length) {
            if (target === ANGLE_FILE_PREFIX) {
              this.linkState = 'dest-bracket'
            } else if (this.linkKind === 'inline') {
              this.linkState = 'dest-inline'
              this.parenDepth = 0
            } else {
              this.linkState = 'dest-ref'
            }
          }
          return ''
        }
        // Prefix mismatch: emit buffered characters and re-evaluate `ch` normally.
        const flushed = this.destBuffer
        this.destBuffer = ''
        this.linkState = 'none'
        return flushed + this.step(ch)
      }
      case 'dest-bracket': {
        if (ch === '>') {
          const inner = this.destBuffer.slice(1)
          const rewritten = rewriteLocalFileUrl(inner)
          const result = rewritten ?? `${this.destBuffer}>`
          this.destBuffer = ''
          this.linkState = 'none'
          return result
        }
        if (ch === '\r' || ch === '\n' || ch === '<' || this.destBuffer.length >= MAX_DEST_LEN) {
          const flushed = this.destBuffer
          this.destBuffer = ''
          this.linkState = 'none'
          return flushed + this.step(ch)
        }
        this.destBuffer += ch
        return ''
      }
      case 'dest-inline': {
        if (ch === '(') {
          this.parenDepth += 1
          if (this.destBuffer.length >= MAX_DEST_LEN) {
            const flushed = this.destBuffer
            this.destBuffer = ''
            this.linkState = 'none'
            return flushed + this.step(ch)
          }
          this.destBuffer += ch
          return ''
        }
        if (ch === ')') {
          if (this.parenDepth > 0) {
            this.parenDepth -= 1
            this.destBuffer += ch
            return ''
          }
          const result = rewriteInlineDestination(this.destBuffer)
          this.destBuffer = ''
          this.linkState = 'none'
          return `${result})`
        }
        if (ch === '\r' || ch === '\n' || this.destBuffer.length >= MAX_DEST_LEN) {
          const flushed = this.destBuffer
          this.destBuffer = ''
          this.linkState = 'none'
          return flushed + this.step(ch)
        }
        this.destBuffer += ch
        return ''
      }
      case 'dest-ref': {
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
          const rewritten = rewriteLocalFileUrl(this.destBuffer) ?? this.destBuffer
          this.destBuffer = ''
          this.linkState = 'none'
          return rewritten + this.step(ch)
        }
        if (this.destBuffer.length >= MAX_DEST_LEN) {
          const flushed = this.destBuffer
          this.destBuffer = ''
          this.linkState = 'none'
          return flushed + this.step(ch)
        }
        this.destBuffer += ch
        return ''
      }
      default:
        return undefined
    }
  }
}

/**
 * Rewrite local `file://` Markdown links, images, and reference definitions in
 * one complete text string into angle-bracketed filesystem paths.
 *
 * @param text - Markdown text produced by an external harness driver.
 * @returns Markdown text with local `file://` destinations normalized for DSH rendering.
 */
export function normalizeMarkdownFileLinks(text: string): string {
  const normalizer = new MarkdownFileLinkNormalizer()
  return normalizer.push(text) + normalizer.flush()
}
