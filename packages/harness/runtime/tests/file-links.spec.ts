/** Unit tests for streaming and batch Markdown `file://` link normalization. */
import { describe, expect, it } from 'vitest'
import { MarkdownFileLinkNormalizer, normalizeMarkdownFileLinks } from '../src/file-links.ts'

function streamBySize(input: string, chunkSize: number): string {
  const normalizer = new MarkdownFileLinkNormalizer()
  let out = ''
  for (let i = 0; i < input.length; i += chunkSize) {
    out += normalizer.push(input.slice(i, i + chunkSize))
  }
  return out + normalizer.flush()
}

describe('normalizeMarkdownFileLinks', () => {
  it('rewrites local POSIX file:// links, images, CJK paths, and line fragments', () => {
    const input = [
      '- 镜 1：[第一镜关键帧.png](file:///Users/example/Desktop/示例目录/sample-project/第一镜关键帧.png)',
      '- 笔记：[学习笔记.md](file:///Users/example/Desktop/学习笔记.md#L10-L20)',
      '- 行号：[index.ts](file:///workspace/src/index.ts:24:5)',
      '- 本地主句：[readme.md](FILE://localhost/Users/example/My%20Notes/readme.md)',
      '![预览](file:///Users/example/Desktop/图1.png)',
    ].join('\n')

    const expected = [
      '- 镜 1：[第一镜关键帧.png](</Users/example/Desktop/示例目录/sample-project/第一镜关键帧.png>)',
      '- 笔记：[学习笔记.md](</Users/example/Desktop/学习笔记.md#L10-L20>)',
      '- 行号：[index.ts](</workspace/src/index.ts:24:5>)',
      '- 本地主句：[readme.md](</Users/example/My%20Notes/readme.md>)',
      '![预览](</Users/example/Desktop/图1.png>)',
    ].join('\n')

    expect(normalizeMarkdownFileLinks(input)).toBe(expected)
    expect(streamBySize(input, 1)).toBe(expected)
    expect(streamBySize(input, 3)).toBe(expected)
    expect(streamBySize(input, 7)).toBe(expected)
  })

  it('normalizes Windows drive paths, angle-bracketed links, titles, parentheses, and unencoded spaces', () => {
    const input = [
      '[win](file:///C:/Users/example/notes.md#L12)',
      '[win-enc](file:///D%3A/work/file.ts)',
      '[angled](<file:///Users/example/My Files/a (1).png> "图")',
      '[titled](file:///Users/example/a.png "Preview (final)")',
      '[parens](file:///Users/example/shot_(1).png)',
      '[spaces](file:///Users/example/My Folder/第一镜 1.png)',
      '[![thumb](file:///tmp/thumb.png)](file:///tmp/full.png)',
    ].join('\n')

    const expected = [
      '[win](<C:/Users/example/notes.md#L12>)',
      '[win-enc](<D:/work/file.ts>)',
      '[angled](</Users/example/My Files/a (1).png> "图")',
      '[titled](</Users/example/a.png> "Preview (final)")',
      '[parens](</Users/example/shot_(1).png>)',
      '[spaces](</Users/example/My Folder/第一镜 1.png>)',
      '[![thumb](</tmp/thumb.png>)](</tmp/full.png>)',
    ].join('\n')

    expect(normalizeMarkdownFileLinks(input)).toBe(expected)
    expect(streamBySize(input, 1)).toBe(expected)
    expect(streamBySize(input, 5)).toBe(expected)
  })

  it('rewrites reference-style link definitions including EOF without trailing newline', () => {
    const input = [
      'See [first][1] and [second][2].',
      '',
      '[1]: <file:///Users/example/My Notes.md> "Notes"',
      '[2]: file:///Users/example/a.png',
    ].join('\n')

    const expected = [
      'See [first][1] and [second][2].',
      '',
      '[1]: </Users/example/My Notes.md> "Notes"',
      '[2]: </Users/example/a.png>',
    ].join('\n')

    expect(normalizeMarkdownFileLinks(input)).toBe(expected)
    expect(streamBySize(input, 1)).toBe(expected)
    expect(streamBySize(input, 4)).toBe(expected)
  })

  it('leaves fenced code blocks, inline code spans, non-local hosts, queries, and non-file links unchanged', () => {
    const input = [
      'Inline code `[a](file:///tmp/a.png)` and ``[b](file:///tmp/b.png)`` stay intact.',
      'Escaped \\`not code\\` then [real](file:///tmp/real.png).',
      '```inline``` [after-inline](file:///tmp/after.png)',
      '',
      '```markdown',
      '[fenced](file:///tmp/fenced.png)',
      '```',
      '',
      '~~~~md',
      '[tilde](file:///tmp/tilde.png)',
      '~~~',
      '[still-in-tilde](file:///tmp/still.png)',
      '~~~~',
      '',
      'After fence: [ok](file:///tmp/ok.png)',
      'Untouched: [web](https://example.com) [plain](/tmp/plain.png) [remote](file://server/share/a.png) [query](file:///tmp/a.png?raw=1) [root](file:///) [bad](file:///tmp/%ZZ.png)',
    ].join('\n')

    const expected = [
      'Inline code `[a](file:///tmp/a.png)` and ``[b](file:///tmp/b.png)`` stay intact.',
      'Escaped \\`not code\\` then [real](</tmp/real.png>).',
      '```inline``` [after-inline](</tmp/after.png>)',
      '',
      '```markdown',
      '[fenced](file:///tmp/fenced.png)',
      '```',
      '',
      '~~~~md',
      '[tilde](file:///tmp/tilde.png)',
      '~~~',
      '[still-in-tilde](file:///tmp/still.png)',
      '~~~~',
      '',
      'After fence: [ok](</tmp/ok.png>)',
      'Untouched: [web](https://example.com) [plain](/tmp/plain.png) [remote](file://server/share/a.png) [query](file:///tmp/a.png?raw=1) [root](file:///) [bad](file:///tmp/%ZZ.png)',
    ].join('\n')

    expect(normalizeMarkdownFileLinks(input)).toBe(expected)
    expect(streamBySize(input, 1)).toBe(expected)
    expect(streamBySize(input, 2)).toBe(expected)
    expect(streamBySize(input, 6)).toBe(expected)
  })

  it('handles inline code inside link labels and preserves incomplete links on flush', () => {
    expect(streamBySize('[`notes.md`](file:///tmp/notes.md)', 1)).toBe('[`notes.md`](</tmp/notes.md>)')
    expect(streamBySize('Interrupted [a](file:///tmp/cut', 1)).toBe('Interrupted [a](file:///tmp/cut')
    expect(streamBySize('Prefix mismatch [a](foo.md) [b](<foo.md>)', 1)).toBe('Prefix mismatch [a](foo.md) [b](<foo.md>)')
  })
})
