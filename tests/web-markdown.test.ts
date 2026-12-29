import assert from 'node:assert/strict'
import { test } from 'node:test'
import { render } from 'preact-render-to-string'
import { Markdown } from '../web/markdown.ts'

const html = (text: string) => render(Markdown({ text }))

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

test('code language is restricted and text preserves literal entities and angle brackets', () => {
  const source = 'a < b & c &amp;'
  for (const text of [source, '`' + source + '`', '```ts\n' + source + '\n```'])
    assert.match(html(text), /a &lt; b &amp; c &amp;amp;/)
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
