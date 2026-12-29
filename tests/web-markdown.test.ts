import assert from 'node:assert/strict'
import { test } from 'node:test'
import { toChildArray, type ComponentChildren, type VNode } from 'preact'
import { markdown } from '../web/markdown.ts'

function nodes(children: ComponentChildren): VNode<{ children?: ComponentChildren; href?: string }>[] {
  return toChildArray(children).flatMap((c) =>
    typeof c === 'object' && 'props' in c ? [c, ...nodes(c.props.children)] : [],
  )
}

test('headings, paragraphs, emphasis, links, lists and code become elements', () => {
  const text =
    '# Title\n\n**bold** and *italic* with `code`\n- first\n- second\n1. [go](https://example.org)\n```\n**literal**\n```'
  const result = nodes(markdown(text))
  assert.deepEqual(
    result.map((n) => n.type),
    ['h2', 'p', 'strong', 'em', 'code', 'ul', 'li', 'li', 'ol', 'li', 'a', 'pre', 'code'],
  )
  assert.equal(result.at(-1)?.props.children, '**literal**')
})

test('agent HTML and active URLs stay text, including inside code', () => {
  const text =
    '<script>alert(1)</script> [bad](javascript:alert) [x](data:text/html,test) [relative](/api)\n```\n[a](https://example.org)\n```'
  const result = nodes(markdown(text))
  assert.deepEqual(
    result.map((n) => n.type),
    ['p', 'pre', 'code'],
  )
  assert.equal(
    result.some((n) => 'dangerouslySetInnerHTML' in n.props),
    false,
  )
  const links = nodes(markdown('[ok](http://example.org) [also](https://example.org)')).filter((n) => n.type === 'a')
  assert.deepEqual(
    links.map((n) => n.props.href),
    ['http://example.org', 'https://example.org'],
  )
})
