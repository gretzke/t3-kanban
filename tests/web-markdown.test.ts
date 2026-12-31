import assert from 'node:assert/strict'
import { test } from 'node:test'
import { h } from 'preact'
import { render } from 'preact-render-to-string'
import { Markdown } from '../web/markdown.ts'

const html = (text: string) => render(h(Markdown, { text }))

test('renders rich text, nested lists, tasks, rules, quotes and tables', () => {
  const result = html(
    '# Title\n\n> **Bold** and *italic*\n\n---\n\n- [x] Read\n  - Sub\n- [ ] Write\n\n1. First\n\n| Label | Value |\n|---|---|\n| One | `Two` |',
  )
  for (const tag of ['h2', 'blockquote', 'strong', 'em', 'hr', 'ol', 'table', 'th', 'td', 'code'])
    assert.ok(result.includes('<' + tag + '>') || result.includes('<' + tag + '/>'), tag)
  assert.equal(result.match(/<ul>/g)?.length, 2)
  assert.equal(result.match(/type="checkbox"/g)?.length, 2)
  assert.equal(result.match(/disabled/g)?.length, 2)
  assert.equal(result.match(/checked/g)?.length, 1)
})

test('raw HTML stays text inside blocks, headings, link labels and cells', () => {
  const tag = '<img src=x onerror=alert(1)>'
  for (const text of [
    '<script>alert(1)</script>',
    tag,
    '# ' + tag,
    '[' + tag + '](https://example.org)',
    '| Header |\n|---|\n| ' + tag + ' |',
  ]) {
    const result = html(text)
    assert.doesNotMatch(result, /<(script|img)\b/i)
    assert.match(result, /&lt;(img|script)/)
  }
})

test('only absolute web links are active, images never load', () => {
  for (const url of [
    'javascript:x',
    'data:text/html,test',
    'vbscript:x',
    'JaVaScRiPt:x',
    'java\nscript:x',
    '//example.org',
    '/relative',
    '../test',
    'file:///test',
  ]) {
    assert.doesNotMatch(html('[label](' + url + ') ![alt](' + url + ')'), /<(a |img)/i, url)
  }
  const result = html('[web](http://example.org) ![alt](https://example.org/file.jpg)')
  assert.doesNotMatch(result, /<img/)
  assert.match(result, />alt<\/a>/)
  assert.equal(result.match(/target="_blank" rel="noopener noreferrer"/g)?.length, 2)
  assert.match(result, /href="https:\/\/example.org\/file.jpg"/)
})

test('on a Mac, a thread link opens the app, and a text cannot write a link of the app itself', (t) => {
  const thread = 'https://app.t3.codes/threads/env-1/mcp%3Alaunch%3A1'
  const mac = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 0 }
  assert.match(html(thread), /<a href="https:\/\/app\.t3\.codes\/threads\/env-1\/mcp%3Alaunch%3A1" target="_blank"/)
  t.mock.getter(globalThis, 'navigator', () => mac)
  for (const text of [thread, '[Chat](' + thread + ')'])
    assert.match(html(text), /<a href="t3code:\/\/threads\/env-1\/mcp%3Alaunch%3A1">/)
  assert.match(html('[web](https://example.org)'), /target="_blank"/)
  for (const text of ['[x](t3code://threads/a/b)', '<t3code://threads/a/b>', 't3code://threads/a/b'])
    assert.doesNotMatch(html(text), /<a /)
})

test('prose decodes references once and code preserves the literal source', () => {
  const source = 'a < b & c &amp; &#65; &#x42; &copy; &amp;amp; &#38;copy;'
  for (const text of [source, '# ' + source, '| Header |\n|---|\n| ' + source + ' |'])
    assert.match(html(text), /a &lt; b &amp; c &amp; A B © &amp;amp; &amp;copy;/)
  for (const text of ['`' + source + '`', '```ts\n' + source + '\n```'])
    assert.match(html(text), /a &lt; b &amp; c &amp;amp; &amp;#65; &amp;#x42; &amp;copy; &amp;amp;amp; &amp;#38;copy;/)
  assert.doesNotMatch(html('&#60;img onerror=alert(1)&gt;'), /<img/)
})

test('code language is restricted', () => {
  assert.match(html('```ts-2\ncode\n```'), /class="language-ts-2"/)
  assert.doesNotMatch(html('```js" onclick="alert(1)\ncode\n```'), /language-|onclick/)
})

test('deep nesting returns the full source as plain text', () => {
  for (const count of [51, 1000, 100000]) {
    const result = html('>'.repeat(count) + ' **text**')
    assert.equal(result, '<div class="markdown plain">' + '>'.repeat(count) + ' **text**</div>')
  }
  assert.match(
    html('  - item\n' + Array.from({ length: 60 }, (_, i) => '  '.repeat(i + 2) + '- item').join('\n')),
    /markdown plain/,
  )
})

test('a linked image uses the outer link and shows only its alt text', () => {
  const result = html('[**![A &amp; B](https://example.org/image)**](https://example.org/page)')
  assert.equal(result.match(/<a /g)?.length, 1)
  assert.match(result, /href="https:\/\/example.org\/page"/)
  assert.match(result, /A &amp; B/)
  assert.doesNotMatch(result, /<img|\/image/)
})

test('a linked image keeps its own link if the outer address is not a web address', () => {
  const result = html('[![alt](https://example.org/pic.png)](relative/path)')
  assert.match(result, /<a href="https:\/\/example.org\/pic.png"[^>]*>alt<\/a>/)
  assert.doesNotMatch(result, /relative/)
})

test('ordered lists keep the first number and reference definitions stay hidden', () => {
  assert.match(html('17. One\n18. Two'), /<ol start="17">/)
  assert.match(html('0) Zero'), /<ol start="0">/)
  const result = html('[Go][ref]\n\n[ref]: https://example.org/')
  assert.match(result, /href="https:\/\/example.org\/"/)
  assert.doesNotMatch(result, /\[ref\]/)
})

test('list indentation and item count are bounded before lexing', () => {
  for (const indent of [' '.repeat(41), '\t'.repeat(10) + ' ', ' '.repeat(101)]) {
    for (const marker of ['*', '+', '-', '1.', '2)']) {
      assert.match(html(indent + marker + ' item'), /markdown plain/)
    }
  }
  assert.doesNotMatch(html('\t'.repeat(10) + '- item'), /markdown plain/)
  assert.match(html('- x\n'.repeat(3001)), /markdown plain/)
  const nested = Array.from({ length: 1000 }, (_, i) => '  '.repeat(i) + '- item').join('\n')
  assert.match(html(nested.slice(0, 500000)), /markdown plain/)
})

const isPlain = (text: string) => html(text).startsWith('<div class="markdown plain">')

test('markers after quotes and other markers count too', () => {
  for (const line of ['> - x\n', '> > 1. x\n']) {
    assert.ok(isPlain(line.repeat(3001)), line)
    assert.ok(!isPlain(line.repeat(3000)), line)
  }
  assert.ok(isPlain('- - x\n'.repeat(1501)))
  assert.ok(isPlain('- '.repeat(26) + 'x'))
})

const table = (columns: number, rows: number) =>
  '|cell'.repeat(columns) + '|\n' + '|---'.repeat(columns) + '|\n' + '|x|\n'.repeat(rows)

test('a table with too many cells shows the document as plain text', () => {
  assert.ok(isPlain('**Before**\n\n' + table(100, 51)))
  assert.match(html(table(100, 50) + '\n' + table(100, 50)), /<table>/)
  assert.ok(isPlain(table(100, 51).replace(/^/gm, '> ')))
  const start = performance.now()
  assert.ok(isPlain(table(1000, 1000)))
  assert.ok(isPlain(table(1000, 150_000)))
  assert.ok(performance.now() - start < 2000)
})

test('lines in a code fence do not count as lists and tables', () => {
  const code = '- x\n'.repeat(3001) + ' '.repeat(50) + '- y\n' + table(100, 51)
  const indented = (text: string, lead: string) => text.replace(/^(?=.)/gm, lead)
  for (const text of [
    '```yaml\n' + code + '```',
    'Text\n~~~\n' + code + '```\n' + code + '~~~~\n- After',
    '- [ ] Step\n\n' + indented('```\n' + code + '```', '  '),
    indented('```\n' + code + '```', '> '),
  ]) {
    assert.ok(!isPlain(text), text.slice(0, 20))
    assert.match(html(text), /<pre><code/)
  }
})

test('text that only looks like a fence hides no lists', () => {
  const items = '- x\n'.repeat(3001)
  for (const text of [
    '<!--\n```\n-->\n\n',
    '<div>\n```\n\n',
    '[a]: /x "t\n```\n"\n\n',
    '- ```\n  ```\n',
    '> ```\n\n',
    '- a\n\n  ```\n',
    '``` a`\n',
    '```\ncode\n```\n',
  ])
    assert.ok(isPlain(text + items), text)
})
